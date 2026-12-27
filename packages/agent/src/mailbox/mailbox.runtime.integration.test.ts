import { PGlite } from '@electric-sql/pglite';
import { untilAborted } from '@zukhruf/async';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { test } from '@zukhruf/parameterized-test';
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
  type AgentHost,
  AgentRuntime,
  PgBossTurnQueue,
  TurnQueue,
  type TurnRef,
  defineStack,
} from '@deepagents/agent';
import { InMemoryContextStore, StreamStore } from '@deepagents/context';
import { createBashTool } from '@deepagents/sandbox';
import { VirtualSandboxEnvironment } from '@deepagents/sandbox/virtual';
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

/** The tag of a user message the runtime writes for the model alone. */
const contentKindMetadataSchema = z.object({
  zukhruf: z.object({ contentKind: z.string() }),
});

const root = { chatId: 'root', userId: 'user-1' };
const researcher = { chatId: 'researcher', userId: 'user-1' };
const reviewer = { chatId: 'reviewer', userId: 'user-1' };

/** Runs `beforeClaim` right before each write that moves a stream from queued to running, a worker's claim. */
class ClaimObservedStreamStore extends StreamStore<'sqlite'> {
  readonly #beforeClaim: (streamId: string) => Promise<void>;

  constructor(
    database: DatabaseSync,
    beforeClaim: (streamId: string) => Promise<void>,
  ) {
    super(new SqliteDatabase(database));
    this.#beforeClaim = beforeClaim;
  }

  override async updateStream(
    ...[streamId, update]: Parameters<StreamStore<'sqlite'>['updateStream']>
  ) {
    const stream = await this.getStream(streamId);
    if (stream !== undefined && update(stream)?.status === 'running') {
      await this.#beforeClaim(streamId);
    }
    return super.updateStream(streamId, update);
  }
}

async function runtimeHarness(
  model: AgentDeclaration['model'],
  options?: {
    /** Wraps the real queue; the runtime pushes through the returned one. */
    turnQueue?: (
      queue: PgBossTurnQueue,
      mailboxStore: SqliteMailboxStore,
    ) => TurnQueue;
    streamStore?: StreamStore<'sqlite'>;
    sandbox?: AgentDeclaration['sandbox'];
    providerOptions?: AgentDeclaration['providerOptions'];
  },
) {
  const declaration: AgentDeclaration = {
    name: 'researcher',
    model,
    sandbox: options?.sandbox ?? buildSandbox(),
    providerOptions: options?.providerOptions,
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
  const streamStoreDatabase = open(':memory:');
  const streamStore =
    options?.streamStore ??
    new StreamStore(new SqliteDatabase(streamStoreDatabase));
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
  store: StreamStore<'sqlite'>,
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

const stops = [
  {
    name: 'Stop',
    run: (runtime: AgentHost, turnId: string): Promise<unknown> =>
      runtime.observe(researcher).cancel(turnId),
  },
  {
    name: 'archive',
    run: (runtime: AgentHost): Promise<unknown> =>
      runtime.archiveSession(researcher),
  },
];

/** What fails in a regenerate before it samples: `open` runs before the turn records its answer's placeholder, `options` after. */
const failures = [
  { name: 'sandbox does not open', step: 'open' },
  { name: 'provider options throw', step: 'options' },
] as const;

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

  it('hands queue-only mail that waits during a regenerate to the regenerated answer', async (t) => {
    const prompts: unknown[] = [];
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const call = prompts.push(prompt);
        return textResult(`answer ${call}`);
      },
    });
    await using h = await runtimeHarness(model);
    await using _worker = await h.runtime.work();
    const question = userTurn('question', 'what is new?');
    const answered = await h.runtime.enqueue(researcher, question);
    await drainStream(answered.stream);
    await waitFor(
      async () =>
        assert.equal(await h.turnQueue.getTurnActivity(researcher), 'idle'),
      { signal: t.signal, interval: 20 },
    );
    await h.runtime.deliver(
      createInterAgentCommunication({
        author: root,
        recipient: researcher,
        content: 'mail before the regenerate',
      }),
      MessageDeliveryModes.QueueOnly,
    );

    const regenerated = await h.runtime.enqueue(researcher, {
      message: question.message,
      trigger: 'regenerate-message',
    });
    await drainStream(regenerated.stream);

    assert.equal(prompts.length, 2);
    assert.match(
      JSON.stringify(prompts[1]),
      /mail before the regenerate/,
      'the regenerated answer reads the waiting mail',
    );
    const history = await h.runtime.observe(researcher).engine.getMessages();
    assert.deepStrictEqual(
      history.flatMap(({ metadata }) => {
        const mail = communicationMessageMetadataSchema.safeParse(metadata);
        return mail.success ? [mail.data.interAgentCommunication.content] : [];
      }),
      ['mail before the regenerate'],
      'the chain holds the mail once',
    );
    assert.equal(await h.mailboxStore.hasPending(researcher), false);
  });

  it('leaves the mail pending for the next wake when a mailbox turn is cancelled before its claim', async (t) => {
    const prompts: unknown[] = [];
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        prompts.push(prompt);
        return textResult('received');
      },
    });
    using streamStoreDatabase = open(':memory:');
    const cancelled: PromiseWithResolvers<unknown> = Promise.withResolvers();
    const streamStore = new ClaimObservedStreamStore(
      streamStoreDatabase,
      async (streamId) => {
        if (streamId !== wake?.streamId) return;
        cancelled.resolve(h.runtime.observe(researcher).cancel(streamId));
        await waitForStatus(streamStore, streamId, 'cancelled', t.signal);
      },
    );
    await using h = await runtimeHarness(model, { streamStore });
    await h.runtime.deliver(
      createInterAgentCommunication({
        author: root,
        recipient: researcher,
        content: 'mail of the cancelled wake',
      }),
      MessageDeliveryModes.TriggerTurn,
    );
    const wake = await h.turnQueue.getCurrentTurn(researcher);
    assert.equal(wake?.kind, 'mailbox');

    await using _worker = await h.runtime.work();
    await untilAborted(cancelled.promise, t.signal);
    await waitFor(
      async () =>
        assert.equal(await h.turnQueue.getTurnActivity(researcher), 'idle'),
      { signal: t.signal, interval: 20 },
    );

    assert.equal(
      await streamStore.getStreamStatus(wake.streamId),
      'cancelled',
      'the cancelled wake never ran',
    );
    assert.equal(
      prompts.length,
      1,
      'the mail outlives the cancelled wake and starts one turn of its own',
    );
    assert.match(JSON.stringify(prompts[0]), /mail of the cancelled wake/);
    assert.equal(await h.mailboxStore.hasPending(researcher), false);
  });

  it('ends a mailbox wake as empty when another worker drains its mail after the wake found it', async (t) => {
    const prompts: unknown[] = [];
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        prompts.push(prompt);
        return textResult('answer to nothing');
      },
    });
    using streamStoreDatabase = open(':memory:');
    const streamStore = new ClaimObservedStreamStore(
      streamStoreDatabase,
      async () => {
        await h.mailboxStore.drain(researcher);
      },
    );
    await using h = await runtimeHarness(model, { streamStore });
    await h.runtime.deliver(
      createInterAgentCommunication({
        author: root,
        recipient: researcher,
        content: 'mail another worker takes',
      }),
      MessageDeliveryModes.TriggerTurn,
    );
    const wake = await h.turnQueue.getCurrentTurn(researcher);
    assert.equal(wake?.kind, 'mailbox');

    await using _worker = await h.runtime.work();
    await waitFor(
      async () =>
        assert.equal(await h.turnQueue.getTurnActivity(researcher), 'idle'),
      { signal: t.signal, interval: 20 },
    );

    assert.deepStrictEqual(
      {
        status: await streamStore.getStreamStatus(wake.streamId),
        modelCalls: prompts.length,
        chain: await h.runtime.observe(researcher).engine.getMessages(),
      },
      { status: 'completed', modelCalls: 0, chain: [] },
    );
  });

  void test.each(stops, (stop) =>
    test(`${stop.name} of a regenerate during its setup records the waiting mail and starts no model call`, async (t) => {
      const prompts: unknown[] = [];
      const model = new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          prompts.push(prompt);
          return textResult('answer');
        },
      });
      const environment = new VirtualSandboxEnvironment();
      const reopening: PromiseWithResolvers<void> = Promise.withResolvers();
      const reopened: PromiseWithResolvers<void> = Promise.withResolvers();
      let opens = 0;
      await using h = await runtimeHarness(model, {
        sandbox: {
          environment,
          open: async (chat) => {
            opens++;
            if (opens === 2) {
              reopening.resolve();
              await reopened.promise;
            }
            return createBashTool({ sandbox: await environment.open(chat) });
          },
        },
      });
      await using _worker = await h.runtime.work();
      const question = userTurn('question', 'what is new?');
      const answered = await h.runtime.enqueue(researcher, question);
      await drainStream(answered.stream);
      await waitFor(
        async () =>
          assert.equal(await h.turnQueue.getTurnActivity(researcher), 'idle'),
        { signal: t.signal, interval: 20 },
      );
      await h.runtime.deliver(
        createInterAgentCommunication({
          author: root,
          recipient: researcher,
          content: 'mail before the stopped regenerate',
        }),
        MessageDeliveryModes.QueueOnly,
      );
      await environment.delete(researcher);
      const regenerated = await h.runtime.enqueue(researcher, {
        message: question.message,
        trigger: 'regenerate-message',
      });
      await untilAborted(reopening.promise, t.signal);

      const stopping = stop.run(h.runtime, regenerated.id);
      await waitForStatus(h.streamStore, regenerated.id, 'cancelled', t.signal);
      reopened.resolve();
      await untilAborted(stopping, t.signal);
      await waitFor(
        async () =>
          assert.equal(await h.turnQueue.getTurnActivity(researcher), 'idle'),
        { signal: t.signal, interval: 20 },
      );

      assert.equal(prompts.length, 1, 'no model call follows the stop');
      const history = await h.runtime.observe(researcher).engine.getMessages();
      assert.deepStrictEqual(
        history.map(
          ({ id, metadata }) =>
            contentKindMetadataSchema.safeParse(metadata).data?.zukhruf
              .contentKind ?? id,
        ),
        ['question', 'multi_agent.inter_agent_message', 'generic.turn_aborted'],
      );
      assert.match(
        JSON.stringify(history[1]),
        /mail before the stopped regenerate/,
      );
      assert.equal(await h.mailboxStore.hasPending(researcher), false);
    }),
  );

  void test.each(failures, (failure) =>
    test(`a regenerate whose ${failure.name} records the waiting mail and starts no model call`, async (t) => {
      const prompts: unknown[] = [];
      const model = new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          prompts.push(prompt);
          return textResult('answer');
        },
      });
      const environment = new VirtualSandboxEnvironment();
      const runs = { open: 0, options: 0 };
      const enter = (step: keyof typeof runs) => {
        runs[step]++;
        if (step === failure.step && runs[step] === 2) {
          throw new Error(`${failure.name} in the regenerate`);
        }
      };
      await using h = await runtimeHarness(model, {
        sandbox: {
          environment,
          open: async (chat) => {
            enter('open');
            return createBashTool({ sandbox: await environment.open(chat) });
          },
        },
        providerOptions: () => {
          enter('options');
          return {};
        },
      });
      await using _worker = await h.runtime.work();
      const question = userTurn('question', 'what is new?');
      const answered = await h.runtime.enqueue(researcher, question);
      await drainStream(answered.stream);
      await waitFor(
        async () =>
          assert.equal(await h.turnQueue.getTurnActivity(researcher), 'idle'),
        { signal: t.signal, interval: 20 },
      );
      await h.runtime.deliver(
        createInterAgentCommunication({
          author: root,
          recipient: researcher,
          content: 'mail before the failed regenerate',
        }),
        MessageDeliveryModes.QueueOnly,
      );
      await environment.delete(researcher);

      const regenerated = await h.runtime.enqueue(researcher, {
        message: question.message,
        trigger: 'regenerate-message',
      });
      await waitForStatus(h.streamStore, regenerated.id, 'failed', t.signal);
      await waitFor(
        async () =>
          assert.equal(await h.turnQueue.getTurnActivity(researcher), 'idle'),
        { signal: t.signal, interval: 20 },
      );

      assert.equal(prompts.length, 1, 'no model call follows the failure');
      const history = await h.runtime.observe(researcher).engine.getMessages();
      assert.deepStrictEqual(
        history.map(
          ({ id, metadata }) =>
            contentKindMetadataSchema.safeParse(metadata).data?.zukhruf
              .contentKind ?? id,
        ),
        ['question', 'multi_agent.inter_agent_message'],
      );
      assert.match(
        JSON.stringify(history[1]),
        /mail before the failed regenerate/,
      );
      assert.equal(await h.mailboxStore.hasPending(researcher), false);
    }),
  );
});
