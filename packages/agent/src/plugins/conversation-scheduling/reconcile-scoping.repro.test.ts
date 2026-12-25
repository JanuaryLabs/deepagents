import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { PGlite } from '@electric-sql/pglite';
import { untilAborted } from '@zukhruf/async';
import type { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PgBoss, TestClock, fromPglite } from 'pg-boss';
import { z } from 'zod';

import {
  AgentRuntime,
  PgBossWakeScheduler,
  type Wake,
  defineAgent,
  defineStack,
} from '@deepagents/agent';
import {
  type SchedulingWake,
  conversationScheduling,
  conversationSchedulingCapabilities,
} from '@deepagents/agent/conversation-scheduling';
import { SqliteContextStore, SqliteStreamStore } from '@deepagents/context';
import { SqliteMailboxStore } from '@deepagents/team';

import { buildSandbox } from '../../testing/build-sandbox.fixture.ts';
import { ControlledAgentStorage } from '../../testing/controlled-agent-storage.fixture.ts';
import { ControlledTurnQueue } from '../../testing/controlled-turn-queue.fixture.ts';
import { streamsFor } from '../../testing/streams-for.fixture.ts';
import { usage } from '../../testing/usage.fixture.ts';
import { userTurn } from '../../testing/user-turn.fixture.ts';

/** A database in memory that stores `declaration`, applied as a host applies it before a store opens. */
function installed(declaration: SqliteDeclaration): DatabaseSync {
  const database = open(':memory:');
  declaration.apply(database, { rows: 'keep' });
  return database;
}

/** A runtime's real wake queue, which also keeps every wake it was asked to schedule. */
class RecordedWakeScheduler extends PgBossWakeScheduler<SchedulingWake> {
  readonly scheduled: Wake<SchedulingWake>[] = [];

  override async schedule(wake: Wake<SchedulingWake>): Promise<void> {
    this.scheduled.push(wake);
    await super.schedule(wake);
  }
}

function cronCreatingModel() {
  let call = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      call++;
      const chunks: LanguageModelV4StreamPart[] =
        call === 1
          ? [
              {
                type: 'tool-call',
                toolCallId: 'create-b-cron',
                toolName: 'CronCreate',
                input: JSON.stringify({
                  cron: '*/5 * * * *',
                  prompt: 'B scheduled prompt',
                }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: '' },
                usage,
              },
            ]
          : [
              { type: 'text-start', id: 'text-1' },
              { type: 'text-delta', id: 'text-1', delta: 'done' },
              { type: 'text-end', id: 'text-1' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: '' },
                usage,
              },
            ];
      return {
        stream: simulateReadableStream({ chunks }),
      };
    },
  });
}

/** `metadata.zukhruf.scheduling` as the conversation scheduler writes it. */
const cronMetadataSchema = z.looseObject({
  zukhruf: z.looseObject({
    scheduling: z
      .looseObject({
        cron: z.record(
          z.string(),
          z.looseObject({ generation: z.number(), nextRunAt: z.number() }),
        ),
      })
      .optional(),
  }),
});

function cronDefinition(
  metadata: Record<string, unknown> | undefined,
  definitionId: string,
) {
  const definition =
    cronMetadataSchema.safeParse(metadata).data?.zukhruf.scheduling?.cron[
      definitionId
    ];
  assert.ok(definition, `expected cron definition ${definitionId}`);
  return definition;
}

test('one runtime neither discovers nor consumes another runtime cron', async (t) => {
  // pg-boss, its database and both runtimes read one clock that only this test
  // moves, so B's wake comes due when the test says so.
  await using resources = new AsyncDisposableStack();
  const clock = new TestClock(Date.UTC(2026, 0, 1));
  const pluginClock = { Date: { now: () => clock.now() } };
  const wakeDatabase = resources.adopt(new PGlite(), (value) => value.close());
  const boss = resources.adopt(
    new PgBoss({
      db: fromPglite(wakeDatabase),
      backend: 'pglite',
      schedule: false,
      clock,
      __test__enableSpies: true,
    }),
    (value) => value.stop({ graceful: false }),
  );
  boss.on('error', () => {});
  await boss.start();
  const database = open(':memory:');
  SqliteContextStore.declaration.apply(database, { rows: 'keep' });
  SqliteContextStore.searchDeclaration.apply(database, { rows: 'replace' });
  const store = new SqliteContextStore(database);
  const schedulerA = new RecordedWakeScheduler(boss, { queue: 'wakes-a' });
  const schedulerB = new RecordedWakeScheduler(boss, { queue: 'wakes-b' });
  await schedulerA.initialize();
  await schedulerB.initialize();
  const deliveriesOfB = boss.getSpy('wakes-b');
  const queueA = new ControlledTurnQueue();
  const queueB = new ControlledTurnQueue();
  const streamStoreADatabase = installed(SqliteStreamStore.declaration);
  const streamStoreA = new SqliteStreamStore(streamStoreADatabase);
  const streamStoreBDatabase = installed(SqliteStreamStore.declaration);
  const streamStoreB = new SqliteStreamStore(streamStoreBDatabase);
  const mailboxStoreADatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStoreA = new SqliteMailboxStore(mailboxStoreADatabase);
  const mailboxStoreBDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStoreB = new SqliteMailboxStore(mailboxStoreBDatabase);
  const conversationA = {
    chatId: 'group:participant:A',
    userId: 'shared-user',
  };
  const conversationB = {
    chatId: 'group:participant:B',
    userId: 'shared-user',
  };
  const runtimeASetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: new MockLanguageModelV4({}),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeAStack = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStoreA),
      queue: queueA,
      mailboxStore: mailboxStoreA,
    }),
    clock: globalThis,
    bindings: [
      conversationSchedulingCapabilities.scheduler.bind(schedulerA),
      conversationSchedulingCapabilities.timezone.bind('UTC'),
      conversationSchedulingCapabilities.clock.bind(pluginClock),
    ],
  }));
  const runtimeA = await runtimeASetup.initialize(runtimeAStack);
  const runtimeBSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: cronCreatingModel(),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeBStack = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStoreB),
      queue: queueB,
      mailboxStore: mailboxStoreB,
    }),
    clock: globalThis,
    bindings: [
      conversationSchedulingCapabilities.scheduler.bind(schedulerB),
      conversationSchedulingCapabilities.timezone.bind('UTC'),
      conversationSchedulingCapabilities.clock.bind(pluginClock),
    ],
  }));
  const runtimeB = await runtimeBSetup.initialize(runtimeBStack);
  let workerA: AsyncDisposable | undefined;
  let workerB: AsyncDisposable | undefined;

  try {
    await runtimeA.createSession(conversationA);
    await runtimeB.createSession(conversationB);
    workerB = await runtimeB.work();
    await runtimeB.enqueue(
      conversationB,
      userTurn('create-b-cron-turn', 'create B cron'),
    );
    await queueB.runNext();

    const bWake = schedulerB.scheduled.at(-1);
    assert.ok(bWake, 'B should arm its cron');
    const definitionId = bWake.data.definitionId ?? '';
    assert.notEqual(definitionId, '', 'B cron wake should name its definition');
    const before = cronDefinition(
      (await store.getChat(conversationB.chatId))?.metadata,
      definitionId,
    );
    workerA = await runtimeA.work();

    assert.deepEqual(schedulerA.scheduled, []);
    await runtimeA.observe(conversationA).resume();
    await runtimeB.observe(conversationB).resume();
    assert.deepEqual(schedulerA.scheduled, []);
    assert.deepEqual(schedulerB.scheduled, [bWake]);

    // The wake comes due while only A works: A's worker polls at that time and
    // leaves it.
    await workerB[Symbol.asyncDispose]();
    await clock.setTime(bWake.runAt);
    await clock.tick(0);
    assert.deepStrictEqual(
      {
        wakesOfB: (await boss.findJobs<SchedulingWake>('wakes-b')).map(
          ({ id, state }) => ({ id, state }),
        ),
        workers: boss.getWipData().map(({ name, lastFetchedOn }) => ({
          name,
          lastFetchedOn,
        })),
        scheduledByA: schedulerA.scheduled,
        turnsOfA: queueA.turns,
      },
      {
        wakesOfB: [{ id: bWake.id, state: 'created' }],
        workers: [{ name: 'wakes-a', lastFetchedOn: bWake.runAt.getTime() }],
        scheduledByA: [],
        turnsOfA: [],
      },
      "A leaves B's due wake in B's queue",
    );

    workerB = await runtimeB.work();
    await untilAborted(
      deliveriesOfB.waitForJobWithId(bWake.id, 'completed'),
      t.signal,
    );
    assert.deepEqual(schedulerA.scheduled, []);
    assert.deepEqual(queueA.turns, []);
    assert.equal(queueB.turns.at(-1)?.chatId, conversationB.chatId);

    const after = cronDefinition(
      (await store.getChat(conversationB.chatId))?.metadata,
      definitionId,
    );
    assert.equal(after.generation, before.generation + 1);
    assert.ok(after.nextRunAt > before.nextRunAt);
  } finally {
    await workerA?.[Symbol.asyncDispose]();
    await workerB?.[Symbol.asyncDispose]();
    mailboxStoreADatabase.close();
    mailboxStoreBDatabase.close();
    streamStoreADatabase.close();
    streamStoreBDatabase.close();
    database.close();
  }
});
