import { PGlite } from '@electric-sql/pglite';
import type { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { PgBoss, fromPglite } from 'pg-boss';
import { z } from 'zod';

import {
  type AgentDeclaration,
  AgentRuntime,
  PgBossTurnQueue,
  TurnQueue,
  type TurnRef,
  defineStack,
} from '@deepagents/agent';
import { InMemoryContextStore, SqliteStreamStore } from '@deepagents/context';
import {
  MessageDeliveryModes,
  SqliteMailboxStore,
  createInterAgentCommunication,
} from '@deepagents/team';

import { buildSandbox } from '../testing/build-sandbox.fixture.ts';
import { ControlledAgentStorage } from '../testing/controlled-agent-storage.fixture.ts';
import { deliveredLater } from '../testing/delivered-later.fixture.ts';
import { textResult } from '../testing/stream-results.fixture.ts';
import { streamsFor } from '../testing/streams-for.fixture.ts';
import { usage } from '../testing/usage.fixture.ts';
import { userTurn } from '../testing/user-turn.fixture.ts';

/** A database in memory that stores `declaration`, applied as a host applies it before a store opens. */
function installed(declaration: SqliteDeclaration): DatabaseSync {
  const database = open(':memory:');
  declaration.apply(database, { rows: 'keep' });
  return database;
}

/** The addressing every queued `TurnRef` payload carries. */
const queuedTurnSchema = z.looseObject({
  streamId: z.string(),
  chatId: z.string(),
  userId: z.string(),
  kind: z.enum(['message', 'recovery', 'mailbox']),
});

/** Message metadata the turn executor writes for delivered mail. */
const communicationMessageMetadataSchema = z.object({
  interAgentCommunication: z.looseObject({ content: z.string() }),
});

const root = { chatId: 'root', userId: 'user-1' };
const researcher = { chatId: 'researcher', userId: 'user-1' };
const reviewer = { chatId: 'reviewer', userId: 'user-1' };

async function runtimeHarness(
  model: AgentDeclaration['model'],
  options?: {
    /** Wraps the real queue; the runtime pushes through the returned one. */
    turnQueue?: (
      queue: PgBossTurnQueue,
      mailboxStore: SqliteMailboxStore,
    ) => TurnQueue;
  },
) {
  const declaration: AgentDeclaration = {
    name: 'researcher',
    model,
    sandbox: buildSandbox(),
    instructions: [],
  };
  const pglite = new PGlite();
  const boss = new PgBoss({ db: fromPglite(pglite), backend: 'pglite' });
  boss.on('error', () => {});
  await boss.start();
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const turnQueue = await PgBossTurnQueue.create(boss, {
    pollingIntervalSeconds: 0.5,
    schema: 'pgboss',
  });
  const runtimeQueue =
    options?.turnQueue?.(turnQueue, mailboxStore) ?? turnQueue;
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const runtimeSetup = new AgentRuntime(declaration);
  const runtimeStack = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store: new InMemoryContextStore(),
      streams: streamsFor(streamStore),
      queue: runtimeQueue,
      mailboxStore,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack);
  return {
    runtime,
    boss,
    turnQueue,
    streamStore,
    mailboxStore,
    async [Symbol.asyncDispose]() {
      await boss.stop({ graceful: false });
      await pglite.close();
      streamStoreDatabase.close();
      mailboxStoreDatabase.close();
    },
  };
}

/** Reads the stream to its end; the runtime, not the reader, drives the turn. */
function drainStream(stream: ReadableStream): Promise<void> {
  return stream.pipeTo(new WritableStream());
}

async function waitForStatus(
  store: SqliteStreamStore,
  id: string,
  expected: string,
  signal: AbortSignal,
): Promise<void> {
  await waitFor(
    async () =>
      assert.equal(
        await store.getStreamStatus(id),
        expected,
        `timed out waiting for ${id} to become ${expected}`,
      ),
    { signal, interval: 20 },
  );
}

describe('zukhruf runtime mailbox delivery', () => {
  it('lets the owning conversation cancel a queued mailbox wake', async () => {
    await using h = await runtimeHarness(
      new MockLanguageModelV4({
        doStream: async () => {
          throw new Error('cancelled mailbox wake must not sample the model');
        },
      }),
    );
    await h.runtime.deliver(
      createInterAgentCommunication({
        author: root,
        recipient: researcher,
        content: 'cancel this wake',
      }),
      MessageDeliveryModes.TriggerTurn,
    );
    const jobs = await h.boss.findJobs(h.turnQueue.queue, {
      key: researcher.chatId,
    });
    const wake = queuedTurnSchema.optional().parse(jobs[0]?.data);
    assert.ok(wake);
    assert.equal(wake.kind, 'mailbox');

    await h.runtime.observe(researcher).cancel(wake.streamId);

    assert.equal(
      await h.streamStore.getStreamStatus(wake.streamId),
      'cancelled',
    );
  });

  it('schedules one mailbox turn and makes all accumulated mail model-visible in FIFO order', async (t) => {
    const prompts: unknown[] = [];
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        prompts.push(prompt);
        return textResult('received');
      },
    });
    const wakePushObservations: boolean[] = [];
    class DurabilityRecordingQueue extends TurnQueue {
      readonly #inner: TurnQueue;
      readonly #mailbox: SqliteMailboxStore;

      constructor(inner: TurnQueue, mailbox: SqliteMailboxStore) {
        super();
        this.#inner = inner;
        this.#mailbox = mailbox;
      }

      override async push(turn: TurnRef) {
        if (turn.kind === 'mailbox') {
          wakePushObservations.push(await this.#mailbox.hasPending(researcher));
        }
        return this.#inner.push(turn);
      }

      override getTurnActivity(
        conversation: Pick<TurnRef, 'chatId' | 'userId'>,
      ) {
        return this.#inner.getTurnActivity(conversation);
      }

      override getCurrentTurn(
        conversation: Pick<TurnRef, 'chatId' | 'userId'>,
      ) {
        return this.#inner.getCurrentTurn(conversation);
      }

      override cancel(streamId: string) {
        return this.#inner.cancel(streamId);
      }

      override consume(...args: Parameters<TurnQueue['consume']>) {
        return this.#inner.consume(...args);
      }

      override resumeParked(chatId: string) {
        return this.#inner.resumeParked(chatId);
      }

      override forget(conversation: Pick<TurnRef, 'chatId' | 'userId'>) {
        return this.#inner.forget(conversation);
      }

      override isLost(streamId: string, queuedSince: number) {
        return this.#inner.isLost(streamId, queuedSince);
      }
    }
    await using h = await runtimeHarness(model, {
      turnQueue: (queue, mailboxStore) =>
        new DurabilityRecordingQueue(queue, mailboxStore),
    });
    for (let index = 1; index <= 3; index++) {
      await h.runtime.deliver(
        createInterAgentCommunication({
          author: root,
          recipient: researcher,
          content: `message ${index}`,
        }),
        MessageDeliveryModes.QueueOnly,
      );
    }

    assert.deepStrictEqual(
      await h.boss.findJobs(h.turnQueue.queue, { key: researcher.chatId }),
      [],
      'queue-only mail does not schedule execution',
    );

    await h.runtime.deliver(
      createInterAgentCommunication({
        author: root,
        recipient: researcher,
        content: 'message 4',
      }),
      MessageDeliveryModes.TriggerTurn,
    );

    const jobs = await h.boss.findJobs(h.turnQueue.queue, {
      key: researcher.chatId,
    });
    assert.equal(
      jobs.length,
      1,
      'one trigger schedules exactly one target turn',
    );
    const wake = queuedTurnSchema.optional().parse(jobs[0]?.data);
    assert.ok(wake);
    assert.equal(wake.kind, 'mailbox');
    assert.deepStrictEqual(
      wakePushObservations,
      [true],
      'the communication is durable before the wake is queued',
    );

    await using _worker = await h.runtime.work();

    await waitFor(() => assert.equal(prompts.length, 1), {
      signal: t.signal,
      interval: 20,
    });

    const renderedPrompt = JSON.stringify(prompts[0]);
    const positions = [1, 2, 3, 4].map((index) =>
      renderedPrompt.indexOf(`message ${index}`),
    );
    assert.ok(positions.every((position) => position >= 0));
    assert.deepStrictEqual(
      positions.toSorted((a, b) => a - b),
      positions,
    );
    await waitForStatus(h.streamStore, wake.streamId, 'completed', t.signal);
    const resumed = await h.runtime.observe(researcher).resume();
    assert.ok(
      resumed,
      'the owning conversation can reconnect to a mailbox turn',
    );
    await drainStream(resumed);
    const history = await h.runtime.observe(researcher).engine.getMessages();
    const mailboxHistory = history.filter(
      (message) =>
        message.role === 'user' &&
        message.parts.some(
          (part) =>
            part.type === 'text' && part.text.startsWith('Message Type:'),
        ),
    );
    assert.equal(
      mailboxHistory.length,
      4,
      'each consumed communication is recorded as its own history item',
    );
    assert.deepStrictEqual(
      mailboxHistory.map((message) => message.parts.length),
      [1, 1, 1, 1],
    );
    assert.deepStrictEqual(
      mailboxHistory.map(
        (message) =>
          communicationMessageMetadataSchema.parse(message.metadata)
            .interAgentCommunication.content,
      ),
      ['message 1', 'message 2', 'message 3', 'message 4'],
    );
    const consumed = history
      .filter((message) => message.role === 'user')
      .flatMap((message) =>
        message.parts.flatMap((part) =>
          part.type === 'text' ? [part.text] : [],
        ),
      )
      .join('\n');
    const historyPositions = [1, 2, 3, 4].map((index) =>
      consumed.indexOf(`message ${index}`),
    );
    assert.deepStrictEqual(
      historyPositions.toSorted((a, b) => a - b),
      historyPositions,
      'consumed mail is durable model history in delivery order',
    );
    assert.equal(
      await h.mailboxStore.hasPending(researcher),
      false,
      'consumed mail is not delivered twice',
    );
    assert.equal(await h.mailboxStore.hasPending(reviewer), false);
    const read = await h.runtime.observe(researcher).read();
    assert.deepStrictEqual(
      {
        roles: read.messages.map(({ role }) => role),
        turns: read.turns,
      },
      {
        roles: ['assistant'],
        turns: [
          {
            turnId: wake.streamId,
            status: 'completed',
            messageIds: [wake.streamId],
          },
        ],
      },
      'the session read leaves the mail out and lists the wake as its own turn',
    );
  });

  it('serializes mail behind an active target and exposes it at the next supported turn boundary', async (t) => {
    const firstStarted: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseFirst: PromiseWithResolvers<void> = Promise.withResolvers();
    const prompts: unknown[] = [];
    let active = 0;
    let maxActive = 0;
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const call = prompts.push(prompt);
        return {
          stream: new ReadableStream({
            async start(controller) {
              active++;
              maxActive = Math.max(maxActive, active);
              if (call === 1) {
                firstStarted.resolve();
                await releaseFirst.promise;
              }
              controller.enqueue({ type: 'text-start', id: `text-${call}` });
              controller.enqueue({
                type: 'text-delta',
                id: `text-${call}`,
                delta: `reply ${call}`,
              });
              controller.enqueue({ type: 'text-end', id: `text-${call}` });
              controller.enqueue({
                type: 'finish',
                finishReason: { unified: 'stop', raw: '' },
                usage,
              });
              active--;
              controller.close();
            },
          }),
        };
      },
    });
    await using h = await runtimeHarness(model);
    await using _worker = await h.runtime.work({ concurrency: 2 });

    const running = await h.runtime.enqueue(
      researcher,
      userTurn('active-turn', 'already working'),
    );
    await firstStarted.promise;

    await h.runtime.deliver(
      createInterAgentCommunication({
        author: root,
        recipient: researcher,
        content: 'queued during active turn',
      }),
      MessageDeliveryModes.QueueOnly,
    );
    await h.runtime.deliver(
      createInterAgentCommunication({
        author: root,
        recipient: researcher,
        content: 'wake after active turn',
      }),
      MessageDeliveryModes.TriggerTurn,
    );

    await deliveredLater(h.boss, 1, t.signal);
    assert.equal(
      prompts.length,
      1,
      'no concurrent turn started for the target',
    );
    releaseFirst.resolve();
    await drainStream(running.stream);

    await waitFor(() => assert.equal(prompts.length, 2), {
      signal: t.signal,
      interval: 20,
    });
    assert.equal(maxActive, 1);
    const secondPrompt = JSON.stringify(prompts[1]);
    assert.ok(secondPrompt.includes('queued during active turn'));
    assert.ok(secondPrompt.includes('wake after active turn'));
    assert.ok(
      secondPrompt.indexOf('queued during active turn') <
        secondPrompt.indexOf('wake after active turn'),
    );
  });
});
