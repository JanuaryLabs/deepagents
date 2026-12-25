import type {
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import { PGlite } from '@electric-sql/pglite';
import { createClock } from '@sinonjs/fake-timers';
import { Latch, untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import type { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { open } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import { type UIMessage, isToolUIPart, simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { PgBoss, TestClock, fromPglite } from 'pg-boss';
import { z } from 'zod';

import {
  type AdmissionScope,
  type AgentHost,
  AgentRuntime,
  AgentStorage,
  type AgentTree,
  EmbeddedAgentStorage,
  PgBossWakeScheduler,
  type SettleQueue,
  type TurnRef,
  type Wake,
  WakeScheduler,
  defineAgent,
  defineStack,
  defineTool,
} from '@deepagents/agent';
import {
  type SchedulingWake,
  conversationScheduling,
  conversationSchedulingCapabilities,
} from '@deepagents/agent/conversation-scheduling';
import {
  type ChatUpdater,
  type ContextStore,
  InMemoryContextStore,
  PostgresContextStore,
  SqliteContextStore,
  SqliteStreamStore,
  type StoredChatData,
  isRecord,
} from '@deepagents/context';
import {
  DirectTools,
  SqliteMailboxStore,
  Team,
  ToolNamespace,
} from '@deepagents/team';

import { buildSandbox } from '../../testing/build-sandbox.fixture.ts';
import { ControlledAgentStorage } from '../../testing/controlled-agent-storage.fixture.ts';
import { ControlledSettleQueues } from '../../testing/controlled-settle-queues.fixture.ts';
import {
  ControlledTurnQueue,
  type TurnConsumer,
} from '../../testing/controlled-turn-queue.fixture.ts';
import { textResult } from '../../testing/stream-results.fixture.ts';
import { streamsFor } from '../../testing/streams-for.fixture.ts';
import { usage } from '../../testing/usage.fixture.ts';
import { userTurn } from '../../testing/user-turn.fixture.ts';

/** A database in memory that stores `declaration`, applied as a host applies it before a store opens. */
function installed(declaration: SqliteDeclaration): DatabaseSync {
  const database = open(':memory:');
  declaration.apply(database, { rows: 'keep' });
  return database;
}

/** Installs the storage in its directory, as a host does before the first open, then opens it. */
async function openEmbeddedStorage(
  options: Parameters<typeof EmbeddedAgentStorage.open>[0],
) {
  await EmbeddedAgentStorage.install(options);
  return EmbeddedAgentStorage.open(options);
}

const testPostgres = new Postgres({ environment: process.env });

async function submitApproval(
  runtime: AgentHost,
  conversation: { chatId: string; userId: string },
  toolCallId: string,
) {
  const head = (await runtime.observe(conversation).engine.getMessages()).at(
    -1,
  );
  assert.equal(head?.role, 'assistant');
  const message: UIMessage & { role: 'assistant' } = {
    ...head,
    role: 'assistant',
    parts: head.parts.map((part) =>
      isToolUIPart(part) &&
      part.state === 'approval-requested' &&
      part.toolCallId === toolCallId
        ? {
            ...part,
            state: 'approval-responded',
            approval: { ...part.approval, approved: true },
          }
        : part,
    ),
  };
  await runtime.enqueue(conversation, {
    message,
    trigger: 'submit-message',
  });
}

function messageText(turn: Extract<TurnRef, { kind: 'message' }>): string {
  const part = turn.message.parts.find((part) => part.type === 'text');
  assert.ok(part);
  return part.text;
}

function last<T>(values: readonly T[]): T {
  return values.at(-1) ?? assert.fail('expected a value');
}

/** Holds one operation of a test's double until the test releases it or leaves the gate's scope. */
class Gate implements Disposable {
  readonly #started = new Latch();
  readonly #released = new Latch();

  /** Resolves once the operation is held. */
  get started(): Promise<void> {
    return this.#started.wait();
  }

  async hold(): Promise<void> {
    this.#started.open();
    await this.#released.wait();
  }

  release(): void {
    this.#released.open();
  }

  [Symbol.dispose](): void {
    this.release();
  }
}

/** Runs each turn, then the settle follow-ups its completion recorded. */
class SchedulingTurnQueue extends ControlledTurnQueue {
  readonly pushFaults: Error[] = [];
  readonly #settleQueues: ControlledSettleQueues;

  constructor(settleQueues: ControlledSettleQueues) {
    super();
    this.#settleQueues = settleQueues;
  }

  override async runNext(): Promise<void> {
    await super.runNext();
    await this.#settleQueues.drain();
  }

  readonly #pausedActivityReads: Gate[] = [];
  readonly #running = new Map<string, TurnRef>();

  pauseNextActivityRead(): Gate {
    const gate = new Gate();
    this.#pausedActivityReads.push(gate);
    return gate;
  }

  override async push(turn: TurnRef) {
    const fault = this.pushFaults.shift();
    if (fault) throw fault;
    await super.push(turn);
  }

  override async getTurnActivity(
    conversation: Pick<TurnRef, 'chatId' | 'userId'>,
  ): Promise<'idle' | 'queued' | 'running'> {
    await this.#pausedActivityReads.shift()?.hold();
    if (this.#runningTurn(conversation)) return 'running';
    return super.getTurnActivity(conversation);
  }

  override async getCurrentTurn(
    conversation: Pick<TurnRef, 'chatId' | 'userId'>,
  ) {
    return (
      this.#runningTurn(conversation) ?? super.getCurrentTurn(conversation)
    );
  }

  protected override deliver(
    turn: TurnRef,
    consumer: TurnConsumer,
  ): Promise<void> {
    return super.deliver(turn, {
      ...consumer,
      handler: async (running, context) => {
        this.#running.set(running.streamId, running);
        try {
          await consumer.handler(running, context);
        } finally {
          this.#running.delete(running.streamId);
        }
      },
    });
  }

  #runningTurn(conversation: Pick<TurnRef, 'chatId' | 'userId'>) {
    return this.#running
      .values()
      .find(
        (turn) =>
          turn.chatId === conversation.chatId &&
          turn.userId === conversation.userId,
      );
  }
}

/** Records the wakes that are scheduled and delivers none: `wakeQueue` is for a claim about delivery, retry or a wake's time. */
class RecordingWakeScheduler extends WakeScheduler<SchedulingWake> {
  readonly wakes = new Map<string, Wake<SchedulingWake>>();

  override async schedule(wake: Wake<SchedulingWake>): Promise<void> {
    this.wakes.set(wake.id, wake);
  }

  override async cancel(id: string): Promise<void> {
    this.wakes.delete(id);
  }

  override async consume(): Promise<AsyncDisposable> {
    return new AsyncDisposableStack();
  }
}

/** The scheduling plugin's real wake queue, whose next schedule a test can make fail or wait. */
class FaultableWakeScheduler extends PgBossWakeScheduler<SchedulingWake> {
  readonly scheduleFaults: Error[] = [];
  /** How the plugin ended each delivery, also one that pg-boss had given up on. */
  readonly outcomes: string[] = [];
  readonly #pausedSchedules: Gate[] = [];

  pauseNextSchedule(): Gate {
    const gate = new Gate();
    this.#pausedSchedules.push(gate);
    return gate;
  }

  override async schedule(wake: Wake<SchedulingWake>): Promise<void> {
    const fault = this.scheduleFaults.shift();
    if (fault) throw fault;
    await this.#pausedSchedules.shift()?.hold();
    await super.schedule(wake);
  }

  override consume(
    handler: (wake: Wake<SchedulingWake>) => Promise<void>,
  ): Promise<AsyncDisposable> {
    return super.consume(async (wake) => {
      try {
        await handler(wake);
        this.outcomes.push('done');
      } catch (error) {
        this.outcomes.push(String(error));
        throw error;
      }
    });
  }
}

/** How long pg-boss lets one delivery run before it gives the wake to another worker. */
const DELIVERY_LIMIT_SECONDS = 60;

/** The least that pg-boss waits before a wake's first retry: it picks a random time of 1 to 2 seconds. */
const FIRST_BACKOFF_MS = 1_000;

/** What pg-boss stores of the error a job's handler threw. */
const jobFailureSchema = z.looseObject({ message: z.string() });

/**
 * The scheduling plugin's real wake queue on PGlite. pg-boss, its database and
 * the plugin read one clock that only the test moves, so a wake comes due, and
 * a failed delivery is retried, exactly when the test moves the clock there.
 */
async function wakeQueue(startsAt: number) {
  const queue = 'scheduling-wakes';
  await using opening = new AsyncDisposableStack();
  const clock = new TestClock(startsAt);
  const database = opening.adopt(new PGlite(), (value) => value.close());
  const boss = opening.adopt(
    new PgBoss({
      db: fromPglite(database),
      backend: 'pglite',
      schedule: false,
      clock,
      __test__enableSpies: true,
    }),
    (value) => value.stop({ graceful: false }),
  );
  boss.on('error', () => {});
  await boss.start();
  const scheduler = new FaultableWakeScheduler(boss, {
    queue,
    expireInSeconds: DELIVERY_LIMIT_SECONDS,
  });
  await scheduler.initialize();
  const spy = boss.getSpy(queue);
  const resources = opening.move();

  /** Moves the clock to `at` and lets every idle worker take what is due there. */
  const passTo = async (at: Date) => {
    await clock.setTime(at);
    await clock.tick(0);
  };
  /** Resolves once a delivery of the wake succeeded. */
  const delivered = async (id: string, signal: AbortSignal) => {
    await untilAborted(spy.waitForJobWithId(id, 'completed'), signal);
  };
  return {
    scheduler,
    clock,
    passTo,
    delivered,
    bindings: (timezone: string) => [
      conversationSchedulingCapabilities.scheduler.bind(scheduler),
      conversationSchedulingCapabilities.timezone.bind(timezone),
      conversationSchedulingCapabilities.clock.bind({
        Date: { now: () => clock.now() },
      }),
    ],
    /** The wakes the queue still has to deliver. */
    pending: async (): Promise<Wake<SchedulingWake>[]> =>
      (await boss.findJobs<SchedulingWake>(queue))
        .filter(({ state }) => state !== 'cancelled')
        .map(({ id, startAfter, data }) => ({ id, runAt: startAfter, data })),
    /** Lets the wake come due and waits until its delivery succeeded. */
    deliver: async (
      wake: Pick<Wake<SchedulingWake>, 'id' | 'runAt'>,
      signal: AbortSignal,
    ) => {
      await passTo(wake.runAt);
      await delivered(wake.id, signal);
    },
    /** Resolves once a delivery of the wake failed and pg-boss set its retry. */
    failed: async (id: string, signal: AbortSignal) => {
      const job = await waitFor(
        async () => {
          const [found] = await boss.findJobs<SchedulingWake>(queue, { id });
          assert.equal(found.state, 'retry');
          return found;
        },
        { signal },
      );
      return {
        message: jobFailureSchema.parse(job.output).message,
        startAfter: job.startAfter,
        // The first whole millisecond at which the retry is due: a Date drops
        // the microseconds PostgreSQL keeps.
        retryAt: new Date(job.startAfter.getTime() + 1),
      };
    },
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  };
}

/** A real store whose next chat update a test can hold before it reads the chat. */
class PausableStore extends InMemoryContextStore {
  readonly #pausedUpdates: Gate[] = [];

  pauseNextUpdate(): Gate {
    const gate = new Gate();
    this.#pausedUpdates.push(gate);
    return gate;
  }

  override async updateChat(
    chatId: string,
    update: ChatUpdater,
  ): Promise<StoredChatData> {
    await this.#pausedUpdates.shift()?.hold();
    return super.updateChat(chatId, update);
  }
}

class FailOnceDispatchClearStore extends InMemoryContextStore {
  readonly dispatchClearFaults: Error[] = [];

  override updateChat(
    chatId: string,
    update: ChatUpdater,
  ): Promise<StoredChatData> {
    return super.updateChat(chatId, (chat) => {
      const result = update(chat);
      if (
        result?.metadata !== undefined &&
        dispatchingState(chat.metadata) !== undefined &&
        dispatchingState(result.metadata) === undefined
      ) {
        const fault = this.dispatchClearFaults.shift();
        if (fault) throw fault;
      }
      return result;
    });
  }
}

/**
 * A real storage whose admission's turn push fails while a fault waits, as a
 * queue outage at that moment would. It records the settle follow-ups that ran
 * to their end.
 */
class FailingTurnPushStorage extends AgentStorage {
  readonly pushFaults: Error[] = [];
  readonly settled: { followUp: string; turnId: string }[] = [];
  readonly #inner: AgentStorage;

  constructor(inner: AgentStorage) {
    super();
    this.#inner = inner;
  }

  get store() {
    return this.#inner.store;
  }

  get streams() {
    return this.#inner.streams;
  }

  get queue() {
    return this.#inner.queue;
  }

  get mailboxStore() {
    return this.#inner.mailboxStore;
  }

  get sandboxIdleWakes() {
    return this.#inner.sandboxIdleWakes;
  }

  get deletedConversations() {
    return this.#inner.deletedConversations;
  }

  async settleQueue(followUp: string): Promise<SettleQueue> {
    const queue = await this.#inner.settleQueue(followUp);
    return {
      consume: (handler) =>
        queue.consume(async (intent) => {
          await handler(intent);
          this.settled.push({ followUp, turnId: intent.turnId });
        }),
    };
  }

  admit<T>(
    tree: AgentTree,
    work: (scope: AdmissionScope) => Promise<T>,
  ): Promise<T> {
    return this.#inner.admit(tree, (scope) =>
      work({
        ...scope,
        queue: {
          getTurnActivity: (conversation) =>
            scope.queue.getTurnActivity(conversation),
          push: async (turn) => {
            const fault = this.pushFaults.shift();
            if (fault) throw fault;
            await scope.queue.push(turn);
          },
        },
      }),
    );
  }
}

function dispatchingState(
  metadata: Record<string, unknown> | undefined,
): unknown {
  return storedSchedulingState(metadata)?.dispatching;
}

function dynamicState(metadata: Record<string, unknown> | undefined): unknown {
  return storedSchedulingState(metadata)?.dynamic;
}

function storedSchedulingState(
  metadata: Record<string, unknown> | undefined,
): { dispatching?: unknown; dynamic?: unknown } | undefined {
  const scheduling = storedZukhruf(metadata).scheduling;
  if (!isRecord(scheduling)) return;
  return scheduling;
}

/** The stored `metadata.zukhruf` record, or an empty one when absent. */
function storedZukhruf(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const zukhruf = metadata?.zukhruf;
  return isRecord(zukhruf) ? zukhruf : {};
}

/** Conversation metadata that carries the runtime's `zukhruf` record. */
const zukhrufMetadataSchema = z.looseObject({ zukhruf: z.looseObject({}) });

/** Message metadata the conversation scheduler stamps on scheduled turns. */
const scheduledOriginSchema = z.looseObject({
  zukhruf: z.looseObject({ origin: z.string() }),
});

/** The fields of ScheduleWakeup's tool output these tests read. */
const scheduleWakeupOutputSchema = z.looseObject({
  clampedDelaySeconds: z.number(),
  wasClamped: z.boolean(),
});

/** `metadata.zukhruf.scheduling` as the conversation scheduler writes it. */
const cronSchedulingMetadataSchema = z.looseObject({
  zukhruf: z.looseObject({
    scheduling: z.looseObject({ cron: z.record(z.string(), z.unknown()) }),
  }),
});

function functionToolNames(tools: unknown): string[] {
  if (!Array.isArray(tools)) return [];
  const candidates: unknown[] = tools;
  return candidates
    .filter(
      (tool): tool is LanguageModelV4FunctionTool =>
        typeof tool === 'object' &&
        tool !== null &&
        'type' in tool &&
        tool.type === 'function',
    )
    .map(({ name }) => name)
    .toSorted();
}

function disposableHarness(store: ContextStore = new InMemoryContextStore()) {
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const streams = streamsFor(streamStore);
  const settleQueues = new ControlledSettleQueues();
  const queue = new SchedulingTurnQueue(settleQueues);
  return {
    store,
    streams,
    mailboxStore,
    queue,
    settleQueues,
    [Symbol.dispose]() {
      streamStoreDatabase.close();
      mailboxStoreDatabase.close();
    },
  };
}

function schedulingBindings(
  scheduler: WakeScheduler<SchedulingWake>,
  timezone: string,
) {
  return [
    conversationSchedulingCapabilities.scheduler.bind(scheduler),
    conversationSchedulingCapabilities.timezone.bind(timezone),
    conversationSchedulingCapabilities.clock.bind(
      createClock(Date.UTC(2026, 0, 1)),
    ),
  ];
}

function lastUserText(prompt: unknown): string {
  if (!Array.isArray(prompt)) return '';
  const candidates: unknown[] = prompt;
  const message = candidates
    .filter(
      (
        candidate,
      ): candidate is {
        role: 'user';
        content: Array<{ type: string; text?: string }>;
      } =>
        typeof candidate === 'object' &&
        candidate !== null &&
        'role' in candidate &&
        candidate.role === 'user' &&
        'content' in candidate &&
        Array.isArray(candidate.content),
    )
    .at(-1);
  return (
    message?.content
      .filter((part) => part.type === 'text')
      .map((part) => part.text ?? '')
      .join('') ?? ''
  );
}

function toolModel(
  commands: Map<string, { name: string; input: unknown }>,
  seenUserText: string[],
) {
  const calls = new Map<string, number>();
  return new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      const text = lastUserText(prompt);
      seenUserText.push(text);
      const count = (calls.get(text) ?? 0) + 1;
      calls.set(text, count);
      const command = commands.get(text);
      const chunks: LanguageModelV4StreamPart[] =
        command && count === 1
          ? [
              {
                type: 'tool-call',
                toolCallId: `call-${command.name}-${text}`,
                toolName: command.name,
                input: JSON.stringify(command.input),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: '' },
                usage,
              },
            ]
          : [
              { type: 'text-start', id: 'text-1' },
              {
                type: 'text-delta',
                id: 'text-1',
                delta: `done:${text}`,
              },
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

async function runTurn(
  runtime: AgentHost,
  queue: SchedulingTurnQueue,
  conversation: { chatId: string; userId: string },
  input: string,
) {
  await runtime.enqueue(
    conversation,
    userTurn(`message:${input}:${crypto.randomUUID()}`, input),
  );
  await queue.runNext();
}

test('configured runtime injects top-level Claude-compatible scheduling tools', async () => {
  const scheduler = new RecordingWakeScheduler();
  using h = disposableHarness();
  let modelTools: LanguageModelV4FunctionTool[] = [];
  const model = new MockLanguageModelV4({
    doStream: async ({ tools }) => {
      modelTools = Array.isArray(tools)
        ? tools.filter(
            (candidate): candidate is LanguageModelV4FunctionTool =>
              candidate.type === 'function',
          )
        : [];
      return textResult('done');
    },
  });
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model,
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    multiAgent: Team.codex({
      exposure: new DirectTools(new ToolNamespace('agents')),
    }),
    bindings: [
      conversationSchedulingCapabilities.scheduler.bind(scheduler),
      conversationSchedulingCapabilities.timezone.bind('UTC'),
      conversationSchedulingCapabilities.clock.bind(
        createClock(Date.UTC(2026, 0, 1)),
      ),
    ],
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack);

  await runtime.enqueue(
    { chatId: 'scheduled-tools', userId: 'user-1' },
    userTurn('turn-1', 'show tools'),
  );
  await using _worker = await runtime.work();
  await h.queue.runNext();

  const schedulingTools = modelTools.filter(({ name }) =>
    ['CronCreate', 'CronList', 'CronDelete', 'ScheduleWakeup'].includes(name),
  );
  assert.deepEqual(schedulingTools.map(({ name }) => name).toSorted(), [
    'CronCreate',
    'CronDelete',
    'CronList',
    'ScheduleWakeup',
  ]);
  assert.deepEqual(
    schedulingTools.map(({ providerOptions = {} }) => {
      const byProvider: Partial<typeof providerOptions> = providerOptions;
      return byProvider.openai?.namespace;
    }),
    [undefined, undefined, undefined, undefined],
  );
});

test('CronCreate, CronList, and CronDelete run through the model loop in one conversation', async () => {
  await using wakes = await wakeQueue(Date.UTC(2026, 0, 1));
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'create cron',
      {
        name: 'CronCreate',
        input: { cron: '*/15 * * * *', prompt: 'review progress' },
      },
    ],
    ['list cron', { name: 'CronList', input: {} }],
  ]);
  const seenUserText: string[] = [];
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, seenUserText),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack2 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('Asia/Amman'),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack2);
  const conversation = { chatId: 'cron-tools', userId: 'user-1' };
  await using _worker = await runtime.work();

  await runTurn(runtime, h.queue, conversation, 'create cron');
  const scheduled = await wakes.pending();
  assert.equal(scheduled.length, 1);
  const [cronWake] = scheduled;
  const definitionId = cronWake.data.definitionId;
  assert.match(
    definitionId ?? '',
    /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );

  await runTurn(runtime, h.queue, conversation, 'list cron');
  const listTool = last(
    await runtime.observe(conversation).engine.getMessages(),
  ).parts.find(isToolUIPart);
  assert.deepEqual(listTool?.output, {
    jobs: [
      {
        id: definitionId,
        cron: '*/15 * * * *',
        humanSchedule: 'Every 15 minutes',
        nextRunAt: cronWake.runAt.getTime(),
        timezone: 'Asia/Amman',
        prompt: 'review progress',
      },
    ],
  });

  commands.set('delete cron', {
    name: 'CronDelete',
    input: { id: definitionId },
  });
  await runTurn(runtime, h.queue, conversation, 'delete cron');
  assert.deepEqual(await wakes.pending(), []);

  commands.set('list empty', { name: 'CronList', input: {} });
  await runTurn(runtime, h.queue, conversation, 'list empty');
  const emptyList = last(
    await runtime.observe(conversation).engine.getMessages(),
  ).parts.find(isToolUIPart);
  assert.deepEqual(emptyList?.output, { jobs: [] });
});

test('CronCreate reports the exact next run and timezone for a one-shot cron', async () => {
  await using wakes = await wakeQueue(Date.parse('2026-08-13T12:09:00Z'));
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'create passed one shot',
      {
        name: 'CronCreate',
        input: {
          cron: '8 15 13 8 *',
          prompt: 'run once',
          recurring: false,
        },
      },
    ],
  ]);
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, []),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack3 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('Asia/Amman'),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack3);
  const conversation = { chatId: 'passed-one-shot', userId: 'user-1' };
  await using _worker = await runtime.work();

  await runTurn(runtime, h.queue, conversation, 'create passed one shot');

  const [wake] = await wakes.pending();
  assert.equal(wake.runAt.toISOString(), '2027-08-13T12:08:00.000Z');
  const result = last(
    await runtime.observe(conversation).engine.getMessages(),
  ).parts.find(isToolUIPart);
  assert.deepEqual(result?.output, {
    id: wake.data.definitionId,
    humanSchedule: 'At 03:08 PM, on day 13 of the month, only in August',
    nextRunAt: new Date('2027-08-13T12:08:00Z').getTime(),
    timezone: 'Asia/Amman',
    recurring: false,
    warning:
      'This one-shot cron resolves in calendar year 2027, not 2026. Confirm that year is intended.',
  });
});

test('CronCreate with a day of month and an nth weekday runs on whichever comes first', async () => {
  await using wakes = await wakeQueue(Date.UTC(2026, 0, 1));
  using h = disposableHarness();
  const fifteenthOrFirstMonday = {
    name: 'CronCreate',
    input: { cron: '0 9 15 * 1#1', prompt: 'monthly report', recurring: true },
  };
  const commands = new Map<string, { name: string; input: unknown }>([
    ['create on new year', fifteenthOrFirstMonday],
    ['create after the first monday', fifteenthOrFirstMonday],
  ]);
  const runtime = await new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, []),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  ).initialize(
    defineStack(async () => ({
      storage: new ControlledAgentStorage(h),
      clock: globalThis,
      bindings: wakes.bindings('UTC'),
    })),
  );
  await using _worker = await runtime.work();
  const nextRun = async (chatId: string, prompt: string) => {
    const conversation = { chatId, userId: 'user-1' };
    await runTurn(runtime, h.queue, conversation, prompt);
    const output = z
      .object({ id: z.string(), nextRunAt: z.number() })
      .parse(
        last(
          await runtime.observe(conversation).engine.getMessages(),
        ).parts.find(isToolUIPart)?.output,
      );
    const wake = (await wakes.pending()).find(
      ({ data }) => data.definitionId === output.id,
    );
    return {
      reported: new Date(output.nextRunAt).toISOString(),
      scheduled: wake?.runAt.toISOString(),
    };
  };

  const firstMondayFirst = await nextRun('new-year', 'create on new year');
  await wakes.clock.setTime('2026-01-06T00:00:00Z');
  const fifteenthFirst = await nextRun(
    'after-first-monday',
    'create after the first monday',
  );

  assert.deepStrictEqual(
    { firstMondayFirst, fifteenthFirst },
    {
      firstMondayFirst: {
        reported: '2026-01-05T09:00:00.000Z',
        scheduled: '2026-01-05T09:00:00.000Z',
      },
      fifteenthFirst: {
        reported: '2026-01-15T09:00:00.000Z',
        scheduled: '2026-01-15T09:00:00.000Z',
      },
    },
  );
});

test('parallel model tool calls preserve concurrent cron creates and deletes', async () => {
  const scheduler = new RecordingWakeScheduler();
  using h = disposableHarness();
  const calls = new Map<string, number>();
  let definitionIds: string[] = [];
  const model = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      const text = lastUserText(prompt);
      const count = (calls.get(text) ?? 0) + 1;
      calls.set(text, count);
      let toolCalls: Array<{ id: string; name: string; input: unknown }> = [];
      if (count === 1 && text === 'create two') {
        toolCalls = [
          {
            id: 'create-a',
            name: 'CronCreate',
            input: { cron: '*/10 * * * *', prompt: 'first' },
          },
          {
            id: 'create-b',
            name: 'CronCreate',
            input: { cron: '*/20 * * * *', prompt: 'second' },
          },
        ];
      } else if (count === 1 && text === 'delete two') {
        toolCalls = definitionIds.map((id) => ({
          id: `delete-${id}`,
          name: 'CronDelete',
          input: { id },
        }));
      }
      return {
        stream: simulateReadableStream({
          chunks:
            toolCalls.length > 0
              ? [
                  ...toolCalls.map(
                    ({ id, name, input }): LanguageModelV4StreamPart => ({
                      type: 'tool-call',
                      toolCallId: id,
                      toolName: name,
                      input: JSON.stringify(input),
                    }),
                  ),
                  {
                    type: 'finish' as const,
                    finishReason: { unified: 'tool-calls' as const, raw: '' },
                    usage,
                  },
                ]
              : [
                  { type: 'text-start' as const, id: 'text-1' },
                  { type: 'text-delta' as const, id: 'text-1', delta: 'done' },
                  { type: 'text-end' as const, id: 'text-1' },
                  {
                    type: 'finish' as const,
                    finishReason: { unified: 'stop' as const, raw: '' },
                    usage,
                  },
                ],
        }),
      };
    },
  });
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model,
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack4 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: [
      conversationSchedulingCapabilities.scheduler.bind(scheduler),
      conversationSchedulingCapabilities.timezone.bind('UTC'),
      conversationSchedulingCapabilities.clock.bind(
        createClock(Date.UTC(2026, 0, 1)),
      ),
    ],
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack4);
  const conversation = { chatId: 'parallel-cron', userId: 'user-1' };
  await using _worker = await runtime.work();

  await runTurn(runtime, h.queue, conversation, 'create two');
  definitionIds = [...scheduler.wakes.values()]
    .map(({ data }) => data.definitionId)
    .filter((id): id is string => id !== undefined);
  assert.equal(new Set(definitionIds).size, 2);

  await runTurn(runtime, h.queue, conversation, 'delete two');
  assert.equal(scheduler.wakes.size, 0);
});

test('ScheduleWakeup fires an ask and persists scheduled provenance', async (t) => {
  await using wakes = await wakeQueue(Date.parse('2026-08-12T10:00:00Z'));
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'schedule dynamic',
      {
        name: 'ScheduleWakeup',
        input: {
          delaySeconds: 600,
          reason: 'check after enough time',
          prompt: 'scheduled prompt',
        },
      },
    ],
  ]);
  const seenUserText: string[] = [];
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, seenUserText),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack5 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack5);
  const conversation = { chatId: 'dynamic-tools', userId: 'user-1' };
  await using _worker = await runtime.work();

  await runTurn(runtime, h.queue, conversation, 'schedule dynamic');
  const scheduleTool = last(
    await runtime.observe(conversation).engine.getMessages(),
  ).parts.find(isToolUIPart);
  const scheduleOutput = scheduleWakeupOutputSchema.parse(scheduleTool?.output);
  assert.deepEqual(
    {
      clampedDelaySeconds: scheduleOutput.clampedDelaySeconds,
      wasClamped: scheduleOutput.wasClamped,
    },
    { clampedDelaySeconds: 600, wasClamped: false },
  );

  const [wake] = await wakes.pending();
  assert.equal(wake.runAt.toISOString(), '2026-08-12T10:10:00.000Z');
  await wakes.deliver(wake, t.signal);
  assert.equal(h.queue.turns.length, 1);
  const scheduledTurn = h.queue.turns.at(0);
  assert.strictEqual(scheduledTurn?.kind, 'message');
  assert.equal(
    scheduledOriginSchema.parse(scheduledTurn.message.metadata).zukhruf.origin,
    'scheduled',
  );
  assert.equal(messageText(scheduledTurn), 'scheduled prompt');

  await h.queue.runNext();
  assert.equal(seenUserText.at(-1), 'scheduled prompt');
  assert.ok(!last(seenUserText).includes('check after enough time'));
  const messages = await runtime.observe(conversation).engine.getMessages();
  const scheduledUser = messages.find(
    (message) =>
      message.role === 'user' &&
      message.parts.some(
        (part) => part.type === 'text' && part.text === 'scheduled prompt',
      ),
  );
  assert.equal(
    scheduledOriginSchema.parse(scheduledUser?.metadata).zukhruf.origin,
    'scheduled',
  );
});

test('ScheduleWakeup rejects delays outside its supported window', async () => {
  const scheduler = new RecordingWakeScheduler();
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'schedule immediately',
      {
        name: 'ScheduleWakeup',
        input: {
          delaySeconds: 0,
          reason: 'invalid immediate wake',
          prompt: 'must not be scheduled',
        },
      },
    ],
  ]);
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, []),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack6 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: [
      conversationSchedulingCapabilities.scheduler.bind(scheduler),
      conversationSchedulingCapabilities.timezone.bind('UTC'),
      conversationSchedulingCapabilities.clock.bind(
        createClock(Date.UTC(2026, 0, 1)),
      ),
    ],
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack6);
  const conversation = { chatId: 'invalid-dynamic-delay', userId: 'user-1' };
  await using _worker = await runtime.work();

  await runTurn(runtime, h.queue, conversation, 'schedule immediately');

  assert.equal(scheduler.wakes.size, 0);
  const result = last(
    await runtime.observe(conversation).engine.getMessages(),
  ).parts.find(isToolUIPart);
  assert.equal(result?.state, 'output-error');
});

test('a busy cron window materializes one catch-up ask after queued user work', async (t) => {
  await using wakes = await wakeQueue(Date.parse('2026-08-12T10:00:00Z'));
  using h = disposableHarness();
  const firstStarted: PromiseWithResolvers<void> = Promise.withResolvers();
  const finishFirst: PromiseWithResolvers<void> = Promise.withResolvers();
  const seenUserText: string[] = [];
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'create busy cron',
      {
        name: 'CronCreate',
        input: { cron: '*/10 * * * *', prompt: 'scheduled catch-up' },
      },
    ],
  ]);
  const answering = toolModel(commands, seenUserText);
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      const result = await answering.doStream(options);
      if (lastUserText(options.prompt) === 'long user turn') {
        firstStarted.resolve();
        await finishFirst.promise;
      }
      return result;
    },
  });
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model,
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack7 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack7);
  const conversation = { chatId: 'busy-cron', userId: 'user-1' };
  await using _worker = await runtime.work();
  await runTurn(runtime, h.queue, conversation, 'create busy cron');
  const [wake] = await wakes.pending();
  seenUserText.length = 0;

  await runtime.enqueue(
    conversation,
    userTurn('long-user-turn', 'long user turn'),
  );
  const running = h.queue.runNext();
  await firstStarted.promise;
  await runtime.enqueue(
    conversation,
    userTurn('queued-user-turn', 'queued user turn'),
  );

  const whileBusy: string[][] = [];
  for (let occurrence = 1; occurrence <= 3; occurrence++) {
    await wakes.passTo(new Date(wakes.clock.now() + 10 * 60_000));
    // The first occurrence's wake finds the chat busy and arms no successor.
    await wakes.delivered(wake.id, t.signal);
    whileBusy.push(
      h.queue.turns.map((turn) =>
        turn.kind === 'message' ? messageText(turn) : turn.kind,
      ),
    );
  }
  assert.deepEqual(
    whileBusy,
    [['queued user turn'], ['queued user turn'], ['queued user turn']],
    'no tick materializes scheduled work while busy',
  );

  assert.deepEqual(await wakes.pending(), []);
  await wakes.passTo(new Date(wakes.clock.now() + 5 * 60_000));
  finishFirst.resolve();
  await running;
  assert.deepEqual(
    h.queue.turns.map((turn) =>
      turn.kind === 'message' ? messageText(turn) : turn.kind,
    ),
    ['queued user turn'],
  );

  await h.queue.runNext();
  assert.deepEqual(
    h.queue.turns.map((turn) =>
      turn.kind === 'message' ? messageText(turn) : turn.kind,
    ),
    ['scheduled catch-up'],
  );
  await runtime.enqueue(
    conversation,
    userTurn('later-user-turn', 'later user turn'),
  );
  await h.queue.runNext();
  await h.queue.runNext();
  assert.deepEqual(seenUserText, [
    'long user turn',
    'queued user turn',
    'scheduled catch-up',
    'later user turn',
  ]);
  assert.deepStrictEqual(
    (await wakes.pending()).map(({ runAt, data }) => ({
      definitionId: data.definitionId,
      runAt: runAt.toISOString(),
    })),
    [
      {
        definitionId: wake.data.definitionId,
        runAt: '2026-08-12T10:40:00.000Z',
      },
    ],
    'the catch-up at 10:35 arms the next time of the schedule',
  );
});

test('unconfigured runtime exposes no scheduling tools', async () => {
  using h = disposableHarness();
  let toolNames: string[] = [];
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: new MockLanguageModelV4({
        doStream: async ({ tools }) => {
          toolNames = functionToolNames(tools);
          return textResult('done');
        },
      }),
      sandbox: buildSandbox(),
      instructions: [],
    }),
  );
  const runtimeStack = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack);
  await runtime.enqueue(
    { chatId: 'no-scheduling', userId: 'user-1' },
    userTurn('turn-1', 'show tools'),
  );
  await using _worker = await runtime.work();
  await h.queue.runNext();
  assert.deepEqual(
    toolNames.filter((name) =>
      ['CronCreate', 'CronList', 'CronDelete', 'ScheduleWakeup'].includes(name),
    ),
    [],
  );
});

test('runtime rejects an invalid scheduling timezone during initialization', async () => {
  const scheduler = new RecordingWakeScheduler();
  using h = disposableHarness();
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: new MockLanguageModelV4({}),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: [
      conversationSchedulingCapabilities.scheduler.bind(scheduler),
      conversationSchedulingCapabilities.timezone.bind('Not/A_Timezone'),
      conversationSchedulingCapabilities.clock.bind(
        createClock(Date.UTC(2026, 0, 1)),
      ),
    ],
  }));
  await assert.rejects(
    runtime.initialize(runtimeStack),
    /Invalid scheduling timezone/,
  );
});

test('one conversation-scheduling definition creates a fresh instance per runtime', async () => {
  const scheduler = new RecordingWakeScheduler();
  using h = disposableHarness();
  const plugin = conversationScheduling();
  const declaration = defineAgent({
    name: 'root',
    model: new MockLanguageModelV4({}),
    sandbox: buildSandbox(),
    instructions: [],
    plugins: [plugin],
  });

  const firstSetup = new AgentRuntime(declaration);
  const firstStack = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: schedulingBindings(scheduler, 'UTC'),
  }));
  await using first = await firstSetup.initialize(firstStack);
  const secondSetup = new AgentRuntime(declaration);
  const secondStack = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: schedulingBindings(scheduler, 'UTC'),
  }));
  await using second = await secondSetup.initialize(secondStack);
  assert.notEqual(first.plugin(plugin), second.plugin(plugin));
});

test("one plugin's failing availability neither stops another plugin's nor fails the turn, and is retried", async () => {
  using h = disposableHarness();
  const calls: string[] = [];
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(new Map(), []),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [
        {
          name: 'failing',
          create: () => ({
            initialize: async () => ({
              conversationAvailable: async () => {
                calls.push('failing');
                throw new Error('availability failed');
              },
            }),
          }),
        },
        {
          name: 'following',
          create: () => ({
            initialize: async () => ({
              conversationAvailable: async () => {
                calls.push('following');
              },
            }),
          }),
        },
      ],
    }),
  );
  const runtimeStack = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack);

  await runtime.enqueue(
    { chatId: 'availability', userId: 'user-1' },
    userTurn('turn-1', 'settle'),
  );
  await using _worker = await runtime.work();
  await h.queue.runNext();
  assert.deepStrictEqual(
    {
      following: calls.filter((call) => call === 'following').length,
      retried: calls.filter((call) => call === 'failing').length > 1,
    },
    { following: 1, retried: true },
  );
});

test('failed wake insertion does not commit a cron definition', async () => {
  await using wakes = await wakeQueue(Date.UTC(2026, 0, 1));
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'create during outage',
      {
        name: 'CronCreate',
        input: { cron: '*/10 * * * *', prompt: 'durable prompt' },
      },
    ],
  ]);
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, []),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack8 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack8);
  const conversation = { chatId: 'create-gap', userId: 'user-1' };
  await using _worker = await runtime.work();
  wakes.scheduler.scheduleFaults.push(
    new Error('simulated wake insertion outage'),
  );
  await runTurn(runtime, h.queue, conversation, 'create during outage');
  assert.deepEqual(await wakes.pending(), []);
  const chat = await h.store.getChat(conversation.chatId);
  assert.equal(
    zukhrufMetadataSchema.parse(chat?.metadata).zukhruf.scheduling,
    undefined,
  );
});

test('retrying a completed CronCreate tool call reuses its definition and wake', async () => {
  await using wakes = await wakeQueue(Date.UTC(2026, 0, 1));
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'retry create response',
      {
        name: 'CronCreate',
        input: { cron: '*/10 * * * *', prompt: 'idempotent definition' },
      },
    ],
  ]);
  const root = (model: ReturnType<typeof toolModel>) =>
    defineAgent({
      name: 'root',
      model,
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    });
  const conversation = { chatId: 'create-response-gap', userId: 'user-1' };
  const firstRuntimeSetup = new AgentRuntime(root(toolModel(commands, [])));
  const firstRuntimeStack = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const firstRuntime = await firstRuntimeSetup.initialize(firstRuntimeStack);
  const firstWorker = await firstRuntime.work();
  await runTurn(firstRuntime, h.queue, conversation, 'retry create response');
  const [firstWake] = await wakes.pending();
  await firstWorker[Symbol.asyncDispose]();

  const retriedRuntimeSetup = new AgentRuntime(root(toolModel(commands, [])));
  const retriedRuntimeStack = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const retriedRuntime =
    await retriedRuntimeSetup.initialize(retriedRuntimeStack);
  await using _retriedWorker = await retriedRuntime.work();
  await runTurn(retriedRuntime, h.queue, conversation, 'retry create response');
  assert.deepEqual(await wakes.pending(), [firstWake]);
  const chat = await h.store.getChat(conversation.chatId);
  assert.ok(chat?.metadata);
  const { scheduling } = cronSchedulingMetadataSchema.parse(
    chat.metadata,
  ).zukhruf;
  assert.equal(Object.keys(scheduling.cron).length, 1);
  assert.ok(!('version' in scheduling));
});

test('retry after enqueue-before-dispatch-clear executes one scheduled turn', async (t) => {
  await using wakes = await wakeQueue(Date.UTC(2026, 0, 1));
  const store = new FailOnceDispatchClearStore();
  using h = disposableHarness(store);
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'schedule crash window',
      {
        name: 'ScheduleWakeup',
        input: {
          delaySeconds: 60,
          reason: 'exercise crash window',
          prompt: 'deduplicated scheduled prompt',
        },
      },
    ],
  ]);
  const seenUserText: string[] = [];
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, seenUserText),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack9 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack9);
  const conversation = { chatId: 'advance-gap', userId: 'user-1' };
  await using _worker = await runtime.work();
  await runTurn(runtime, h.queue, conversation, 'schedule crash window');
  const [wake] = await wakes.pending();

  store.dispatchClearFaults.push(
    new Error('simulated dispatch cleanup outage'),
  );
  await wakes.passTo(wake.runAt);
  const failure = await wakes.failed(wake.id, t.signal);
  assert.match(failure.message, /dispatch cleanup outage/);
  assert.ok(
    failure.startAfter.getTime() >= wake.runAt.getTime() + FIRST_BACKOFF_MS,
    'pg-boss retries after a backoff',
  );
  assert.equal(h.queue.turns.length, 1);
  await wakes.deliver({ id: wake.id, runAt: failure.retryAt }, t.signal);
  assert.equal(
    h.queue.turns.length,
    1,
    'the queued occurrence makes the retry ineligible to materialize again',
  );

  await h.queue.runNext();
  assert.equal(
    dispatchingState((await store.getChat(conversation.chatId))?.metadata),
    undefined,
    'settlement retries the durable dispatch and clears it',
  );
  assert.equal(
    h.queue.turns.length,
    0,
    'the retried dispatch resends a known turn identity, which queues nothing',
  );
  assert.equal(
    seenUserText.filter((text) => text === 'deduplicated scheduled prompt')
      .length,
    1,
  );
  const messages = await runtime.observe(conversation).engine.getMessages();
  assert.equal(
    messages.filter(
      (message) =>
        message.role === 'user' &&
        message.parts.some(
          (part) =>
            part.type === 'text' &&
            part.text === 'deduplicated scheduled prompt',
        ),
    ).length,
    1,
  );
});

// DESIGN.md: a queued stream gets a job only in the transaction that made it
// queued, so a failed push leaves no stream for the retry to find.
test('retry after claim-before-enqueue executes one scheduled turn', async (t) => {
  await using wakes = await wakeQueue(Date.UTC(2026, 0, 1));
  await using directory = await new TemporaryFiles().directory('zukhruf-');
  await using embedded = await openEmbeddedStorage({
    directory: directory.path,
  });
  const storage = new FailingTurnPushStorage(embedded);
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'schedule claim crash window',
      {
        name: 'ScheduleWakeup',
        input: {
          delaySeconds: 60,
          reason: 'exercise durable claim',
          prompt: 'claimed scheduled prompt',
        },
      },
    ],
  ]);
  const seenUserText: string[] = [];
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, seenUserText),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack10 = defineStack(async () => ({
    storage,
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack10);
  const conversation = { chatId: 'claim-enqueue-gap', userId: 'user-1' };
  await using _worker = await runtime.work();
  const scheduling = await runtime.enqueue(
    conversation,
    userTurn('schedule-claim', 'schedule claim crash window'),
  );
  await Array.fromAsync(scheduling.stream);
  // The scheduling turn's own follow-up must not find the wake due. It runs to
  // its end only once the turn no longer holds its chat.
  await waitFor(
    () =>
      assert.deepStrictEqual(storage.settled, [
        { followUp: 'conversation-scheduling', turnId: scheduling.id },
      ]),
    { signal: t.signal },
  );
  const [wake] = await wakes.pending();

  storage.pushFaults.push(new Error('simulated turn enqueue outage'));
  await wakes.passTo(wake.runAt);
  const failure = await wakes.failed(wake.id, t.signal);
  assert.match(failure.message, /turn enqueue outage/);
  assert.ok(
    failure.startAfter.getTime() >= wake.runAt.getTime() + FIRST_BACKOFF_MS,
    'pg-boss retries after a backoff',
  );
  assert.equal(await embedded.queue.getTurnActivity(conversation), 'idle');

  await wakes.deliver({ id: wake.id, runAt: failure.retryAt }, t.signal);
  const scheduledUserMessages = async () =>
    (await runtime.observe(conversation).engine.getMessages()).filter(
      (message) =>
        message.role === 'user' &&
        message.parts.some(
          (part) =>
            part.type === 'text' && part.text === 'claimed scheduled prompt',
        ),
    ).length;
  await waitFor(
    async () => {
      assert.equal(await embedded.queue.getTurnActivity(conversation), 'idle');
      assert.equal(await scheduledUserMessages(), 1);
    },
    { signal: t.signal },
  );
  assert.equal(
    seenUserText.filter((text) => text === 'claimed scheduled prompt').length,
    1,
  );
});

test('deleting a claimed cron before materialization prevents its scheduled ask', async (t) => {
  await using wakes = await wakeQueue(Date.UTC(2026, 0, 1));
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'create deletion race',
      {
        name: 'CronCreate',
        input: { cron: '* * * * *', prompt: 'cancelled scheduled prompt' },
      },
    ],
  ]);
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, []),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack11 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack11);
  const conversation = { chatId: 'claimed-delete-race', userId: 'user-1' };
  await using _worker = await runtime.work();
  await runTurn(runtime, h.queue, conversation, 'create deletion race');
  const [wake] = await wakes.pending();
  const definitionId = wake.data.definitionId ?? '';
  assert.notEqual(definitionId, '');
  commands.set('delete claimed cron', {
    name: 'CronDelete',
    input: { id: definitionId },
  });

  using gate = h.queue.pauseNextActivityRead();
  await wakes.passTo(wake.runAt);
  await untilAborted(gate.started, t.signal);
  await runTurn(runtime, h.queue, conversation, 'delete claimed cron');
  gate.release();
  await wakes.delivered(wake.id, t.signal);

  assert.deepEqual(
    h.queue.turns.map((turn) =>
      turn.kind === 'message' ? messageText(turn) : turn.kind,
    ),
    [],
  );
});

test('deleting a claimed cron during successor insertion prevents its scheduled ask', async (t) => {
  await using wakes = await wakeQueue(Date.UTC(2026, 0, 1));
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'create successor race',
      {
        name: 'CronCreate',
        input: { cron: '* * * * *', prompt: 'cancelled successor prompt' },
      },
    ],
  ]);
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, []),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack12 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack12);
  const conversation = { chatId: 'successor-delete-race', userId: 'user-1' };
  await using _worker = await runtime.work();
  await runTurn(runtime, h.queue, conversation, 'create successor race');
  const [wake] = await wakes.pending();
  const definitionId = wake.data.definitionId ?? '';
  assert.notEqual(definitionId, '');
  commands.set('delete successor race', {
    name: 'CronDelete',
    input: { id: definitionId },
  });

  using gate = wakes.scheduler.pauseNextSchedule();
  await wakes.passTo(wake.runAt);
  await untilAborted(gate.started, t.signal);
  await runTurn(runtime, h.queue, conversation, 'delete successor race');
  gate.release();
  await wakes.delivered(wake.id, t.signal);

  assert.deepEqual(
    h.queue.turns.map((turn) =>
      turn.kind === 'message' ? messageText(turn) : turn.kind,
    ),
    [],
  );
  const staleSuccessor = (await wakes.pending()).at(0);
  assert.ok(staleSuccessor);
  await wakes.deliver(staleSuccessor, t.signal);
  assert.equal(h.queue.turns.length, 0);
});

test('failed successor insertion leaves the current cron retryable', async (t) => {
  await using wakes = await wakeQueue(Date.UTC(2026, 0, 1));
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'create recurring crash window',
      {
        name: 'CronCreate',
        input: { cron: '* * * * *', prompt: 'successor prompt' },
      },
    ],
  ]);
  const seenUserText: string[] = [];
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, seenUserText),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack13 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack13);
  const conversation = { chatId: 'successor-gap', userId: 'user-1' };
  await using _worker = await runtime.work();
  await runTurn(
    runtime,
    h.queue,
    conversation,
    'create recurring crash window',
  );
  const [first] = await wakes.pending();

  wakes.scheduler.scheduleFaults.push(
    new Error('simulated wake insertion outage'),
  );
  await wakes.passTo(first.runAt);
  const failure = await wakes.failed(first.id, t.signal);
  assert.match(failure.message, /wake insertion outage/);
  assert.ok(
    failure.startAfter.getTime() >= first.runAt.getTime() + FIRST_BACKOFF_MS,
    'pg-boss retries after a backoff',
  );
  assert.equal(h.queue.turns.length, 0);

  await wakes.deliver({ id: first.id, runAt: failure.retryAt }, t.signal);
  assert.equal(h.queue.turns.length, 1);
  assert.deepStrictEqual(
    (await wakes.pending()).map(({ runAt, data }) => ({
      definitionId: data.definitionId,
      generation: data.generation,
      runAt: runAt.toISOString(),
    })),
    [
      {
        definitionId: first.data.definitionId,
        generation: first.data.generation + 1,
        runAt: '2026-01-01T00:02:00.000Z',
      },
    ],
    'the successful retry arms the successor at the next time of the schedule',
  );
  await h.queue.runNext();
  assert.equal(
    seenUserText.filter((text) => text === 'successor prompt').length,
    1,
  );
});

test('pg-boss can retry successor insertion through a prolonged outage', async (t) => {
  await using wakes = await wakeQueue(Date.UTC(2026, 0, 1));
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'create prolonged outage cron',
      {
        name: 'CronCreate',
        input: { cron: '* * * * *', prompt: 'prolonged outage prompt' },
      },
    ],
  ]);
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, []),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack14 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack14);
  const conversation = { chatId: 'prolonged-successor-gap', userId: 'user-1' };
  await using _worker = await runtime.work();
  await runTurn(runtime, h.queue, conversation, 'create prolonged outage cron');
  const [first] = await wakes.pending();

  wakes.scheduler.scheduleFaults.push(
    new Error('simulated wake insertion outage'),
    new Error('simulated wake insertion outage'),
  );
  await wakes.passTo(first.runAt);
  const firstAttempt = await wakes.failed(first.id, t.signal);
  assert.match(firstAttempt.message, /wake insertion outage/);
  assert.ok(
    firstAttempt.startAfter.getTime() >=
      first.runAt.getTime() + FIRST_BACKOFF_MS,
    'pg-boss retries after a backoff',
  );
  await wakes.passTo(firstAttempt.retryAt);
  const secondAttempt = await wakes.failed(first.id, t.signal);
  assert.match(secondAttempt.message, /wake insertion outage/);
  assert.ok(secondAttempt.retryAt > firstAttempt.retryAt);
  assert.deepStrictEqual(wakes.scheduler.scheduleFaults, []);
  await wakes.deliver({ id: first.id, runAt: secondAttempt.retryAt }, t.signal);

  assert.ok(
    (await wakes.pending()).some(
      ({ data }) =>
        data.definitionId === first.data.definitionId &&
        data.generation === first.data.generation + 1,
    ),
    'the successful retry should persist the successor receipt',
  );
});

test('ScheduleWakeup replacement and stop leave cron definitions active', async (t) => {
  await using wakes = await wakeQueue(Date.UTC(2026, 0, 1));
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'create fixed',
      {
        name: 'CronCreate',
        input: { cron: '0 12 * * *', prompt: 'fixed prompt' },
      },
    ],
    [
      'schedule first',
      {
        name: 'ScheduleWakeup',
        input: { delaySeconds: 61, reason: 'first', prompt: 'first prompt' },
      },
    ],
    [
      'schedule replacement',
      {
        name: 'ScheduleWakeup',
        input: {
          delaySeconds: 3_600,
          reason: 'replacement',
          prompt: 'replacement prompt',
        },
      },
    ],
    ['stop dynamic', { name: 'ScheduleWakeup', input: { stop: true } }],
  ]);
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, []),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack15 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack15);
  const conversation = { chatId: 'replace-stop', userId: 'user-1' };
  await using _worker = await runtime.work();

  await runTurn(runtime, h.queue, conversation, 'create fixed');
  const [cronWake] = await wakes.pending();
  assert.equal(cronWake.data.kind, 'cron');
  await runTurn(runtime, h.queue, conversation, 'schedule first');
  const firstDynamic = (await wakes.pending()).find(
    ({ data }) => data.kind === 'dynamic',
  );
  assert.ok(firstDynamic);

  using replacing = h.queue.pauseNextActivityRead();
  await wakes.passTo(firstDynamic.runAt);
  await untilAborted(replacing.started, t.signal);
  await runTurn(runtime, h.queue, conversation, 'schedule replacement');
  const afterReplacement = await wakes.pending();
  const replacement = afterReplacement.find(
    ({ data }) => data.kind === 'dynamic',
  );
  assert.ok(replacement);
  assert.notEqual(replacement.id, firstDynamic.id);
  assert.equal(replacement.runAt.getTime() - replacement.data.scheduledFor, 0);
  assert.deepEqual(
    afterReplacement.map(({ id }) => id).toSorted(),
    [cronWake.id, replacement.id].toSorted(),
  );
  replacing.release();
  await wakes.delivered(firstDynamic.id, t.signal);
  assert.equal(h.queue.turns.length, 0, 'a replaced receipt must be stale');

  using stopping = h.queue.pauseNextActivityRead();
  await wakes.passTo(replacement.runAt);
  await untilAborted(stopping.started, t.signal);
  await runTurn(runtime, h.queue, conversation, 'stop dynamic');
  assert.deepEqual(await wakes.pending(), [cronWake]);
  stopping.release();
  await wakes.delivered(replacement.id, t.signal);
  assert.equal(h.queue.turns.length, 0, 'a stopped receipt must be stale');
});

test('a queued scheduled turn can be cancelled through AgentObservation', async (t) => {
  await using wakes = await wakeQueue(Date.UTC(2026, 0, 1));
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'schedule cancellable',
      {
        name: 'ScheduleWakeup',
        input: {
          delaySeconds: 60,
          reason: 'cancel before execution',
          prompt: 'must not execute',
        },
      },
    ],
  ]);
  const seenUserText: string[] = [];
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, seenUserText),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack16 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack16);
  const conversation = { chatId: 'scheduled-cancel', userId: 'user-1' };
  await using _worker = await runtime.work();
  await runTurn(runtime, h.queue, conversation, 'schedule cancellable');
  const [wake] = await wakes.pending();
  await wakes.deliver(wake, t.signal);
  const scheduled = h.queue.turns.at(0);
  assert.ok(scheduled);

  await runtime.observe(conversation).cancel(scheduled.streamId);
  assert.equal(h.queue.turns.length, 0);
  assert.ok(!seenUserText.includes('must not execute'));
});

test('cancelling the last queued user turn materializes one overdue occurrence', async (t) => {
  await using wakes = await wakeQueue(Date.parse('2026-08-12T10:00:00Z'));
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'create catch-up cron',
      {
        name: 'CronCreate',
        input: { cron: '*/10 * * * *', prompt: 'cancel catch-up' },
      },
    ],
  ]);
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, []),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack17 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack17);
  const conversation = { chatId: 'cancel-user-for-cron', userId: 'user-1' };
  await using _worker = await runtime.work();
  await runTurn(runtime, h.queue, conversation, 'create catch-up cron');
  const [wake] = await wakes.pending();
  const queued = await runtime.enqueue(
    conversation,
    userTurn('cancel-user-turn', 'cancel me'),
  );
  await wakes.deliver(wake, t.signal);
  assert.equal(h.queue.turns.length, 1);

  await runtime.observe(conversation).cancel(queued.id);
  await h.settleQueues.drain();
  assert.equal(h.queue.turns.length, 1);
  const catchUp = h.queue.turns.at(0);
  assert.strictEqual(catchUp?.kind, 'message');
  assert.equal(
    scheduledOriginSchema.parse(catchUp.message.metadata).zukhruf.origin,
    'scheduled',
  );
  assert.equal(messageText(catchUp), 'cancel catch-up');
});

test('an overdue occurrence waits for approval before materializing', async (t) => {
  await using wakes = await wakeQueue(Date.parse('2026-08-12T10:00:00Z'));
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'create approval cron',
      {
        name: 'CronCreate',
        input: { cron: '*/10 * * * *', prompt: 'approval catch-up' },
      },
    ],
    ['needs approval', { name: 'publish', input: {} }],
  ]);
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, []),
      sandbox: buildSandbox(),
      instructions: [],
      toolApproval: { publish: 'user-approval' },
      tools: {
        publish: defineTool({
          description: 'Publish the result',
          inputSchema: z.object({}),
          execute: async () => 'published',
        }),
      },
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack18 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack18);
  const conversation = { chatId: 'approval-cron', userId: 'user-1' };
  await using _worker = await runtime.work();
  await runTurn(runtime, h.queue, conversation, 'create approval cron');
  const [wake] = await wakes.pending();
  await runTurn(runtime, h.queue, conversation, 'needs approval');
  await wakes.deliver(wake, t.signal);
  assert.equal(h.queue.turns.length, 0);

  await submitApproval(runtime, conversation, 'call-publish-needs approval');
  await h.queue.runNext();
  const catchUp = h.queue.turns.at(0);
  assert.strictEqual(catchUp?.kind, 'message');
  assert.equal(
    scheduledOriginSchema.parse(catchUp.message.metadata).zukhruf.origin,
    'scheduled',
  );
  assert.equal(messageText(catchUp), 'approval catch-up');
});

test('a non-recurring cron fires once and removes its definition', async (t) => {
  await using wakes = await wakeQueue(Date.UTC(2026, 0, 1));
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'create one shot',
      {
        name: 'CronCreate',
        input: {
          cron: '* * * * *',
          prompt: 'one-shot prompt',
          recurring: false,
        },
      },
    ],
  ]);
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, []),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack19 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack19);
  const conversation = { chatId: 'cron-one-shot', userId: 'user-1' };
  await using _worker = await runtime.work();

  await runTurn(runtime, h.queue, conversation, 'create one shot');
  const [wake] = await wakes.pending();
  await wakes.deliver(wake, t.signal);
  await h.queue.runNext();
  assert.deepEqual(await wakes.pending(), []);

  commands.set('list after one shot', { name: 'CronList', input: {} });
  await runTurn(runtime, h.queue, conversation, 'list after one shot');
  const list = last(
    await runtime.observe(conversation).engine.getMessages(),
  ).parts.find(isToolUIPart);
  assert.deepEqual(list?.output, { jobs: [] });
});

test('recurrence keeps the timezone persisted at creation across runtime restart', async (t) => {
  await using wakes = await wakeQueue(Date.UTC(2026, 0, 1));
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'create zoned cron',
      {
        name: 'CronCreate',
        input: { cron: '0 9 * * *', prompt: 'zoned prompt' },
      },
    ],
  ]);
  const declaration = defineAgent({
    name: 'root',
    model: toolModel(commands, []),
    sandbox: buildSandbox(),
    instructions: [],
    plugins: [conversationScheduling()],
  });
  const conversation = { chatId: 'timezone-stability', userId: 'user-1' };
  const firstRuntimeSetup = new AgentRuntime(declaration);
  const firstRuntimeStack2 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('Asia/Amman'),
  }));
  const firstRuntime = await firstRuntimeSetup.initialize(firstRuntimeStack2);
  const firstWorker = await firstRuntime.work();
  await runTurn(firstRuntime, h.queue, conversation, 'create zoned cron');
  const [firstWake] = await wakes.pending();
  await firstWorker[Symbol.asyncDispose]();

  const restartedSetup = new AgentRuntime(declaration);
  const restartedStack = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const restarted = await restartedSetup.initialize(restartedStack);
  await using _restartedWorker = await restarted.work();
  await wakes.deliver(firstWake, t.signal);
  const [successor] = await wakes.pending();
  assert.equal(successor.data.kind, 'cron');
  assert.equal(
    successor.runAt.toISOString(),
    '2026-01-02T06:00:00.000Z',
    '09:00 Asia/Amman remains 06:00 UTC after host timezone changes',
  );
});

test('cron definitions are isolated by conversation and user across runtimes', async () => {
  const scheduler = new RecordingWakeScheduler();
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'create private cron',
      {
        name: 'CronCreate',
        input: { cron: '*/30 * * * *', prompt: 'private prompt' },
      },
    ],
    ['list other conversation', { name: 'CronList', input: {} }],
  ]);
  const declaration = defineAgent({
    name: 'root',
    model: toolModel(commands, []),
    sandbox: buildSandbox(),
    instructions: [],
    plugins: [conversationScheduling()],
  });
  const runtimeSetup = new AgentRuntime(declaration);
  const runtimeStack20 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: schedulingBindings(scheduler, 'UTC'),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack20);
  const worker = await runtime.work();
  await runTurn(
    runtime,
    h.queue,
    { chatId: 'private-a', userId: 'user-a' },
    'create private cron',
  );
  await worker[Symbol.asyncDispose]();

  const otherRuntimeSetup = new AgentRuntime(declaration);
  const otherRuntimeStack = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: schedulingBindings(scheduler, 'UTC'),
  }));
  const otherRuntime = await otherRuntimeSetup.initialize(otherRuntimeStack);
  await using _otherWorker = await otherRuntime.work();
  const other = { chatId: 'private-b', userId: 'user-b' };
  await runTurn(otherRuntime, h.queue, other, 'list other conversation');
  const result = last(
    await otherRuntime.observe(other).engine.getMessages(),
  ).parts.find(isToolUIPart);
  assert.deepEqual(result?.output, { jobs: [] });
});

test('scheduling tools bind to the current root, child, and sibling conversations', async () => {
  const scheduler = new RecordingWakeScheduler();
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'spawn owner',
      {
        name: 'spawn_agent',
        input: {
          agent_type: 'worker',
          task_name: 'owner',
          message: 'create child cron',
          fork_turns: 'none',
        },
      },
    ],
    [
      'create child cron',
      {
        name: 'CronCreate',
        input: { cron: '*/15 * * * *', prompt: 'child-owned' },
      },
    ],
    [
      'spawn sibling',
      {
        name: 'spawn_agent',
        input: {
          agent_type: 'worker',
          task_name: 'sibling',
          message: 'list sibling cron',
          fork_turns: 'none',
        },
      },
    ],
    ['list sibling cron', { name: 'CronList', input: {} }],
    ['list root cron', { name: 'CronList', input: {} }],
  ]);
  const model = toolModel(commands, []);
  const sandbox = buildSandbox();
  const worker = defineAgent({
    name: 'worker',
    model,
    sandbox,
    instructions: [],
  });
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model,
      sandbox,
      instructions: [],
      subagents: [worker],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack21 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: [
      conversationSchedulingCapabilities.scheduler.bind(scheduler),
      conversationSchedulingCapabilities.timezone.bind('UTC'),
      conversationSchedulingCapabilities.clock.bind(
        createClock(Date.UTC(2026, 0, 1)),
      ),
    ],
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack21);
  const root = { chatId: 'scheduling-root', userId: 'user-1' };
  await using _worker = await runtime.work();

  await runTurn(runtime, h.queue, root, 'spawn owner');
  const ownerTurn = h.queue.turns.at(0);
  assert.ok(ownerTurn);
  assert.strictEqual(ownerTurn.kind, 'message');
  const owner = { chatId: ownerTurn.chatId, userId: ownerTurn.userId };
  await h.queue.runNext();
  const ownerWake = [...scheduler.wakes.values()][0];
  assert.deepEqual(ownerWake.data.conversation, owner);
  const definitionId = ownerWake.data.definitionId ?? '';
  assert.notEqual(definitionId, '');

  while (h.queue.turns.length > 0) await h.queue.runNext();
  await runTurn(runtime, h.queue, root, 'spawn sibling');
  const siblingTurn = h.queue.turns.at(0);
  assert.ok(siblingTurn);
  assert.strictEqual(siblingTurn.kind, 'message');
  const sibling = { chatId: siblingTurn.chatId, userId: siblingTurn.userId };
  assert.notEqual(sibling.chatId, owner.chatId);
  await h.queue.runNext();
  const siblingList = last(
    await runtime.observe(sibling).engine.getMessages(),
  ).parts.find(isToolUIPart);
  assert.deepEqual(siblingList?.output, { jobs: [] });

  commands.set('delete sibling cron', {
    name: 'CronDelete',
    input: { id: definitionId },
  });
  while (h.queue.turns.length > 0) await h.queue.runNext();
  await runTurn(runtime, h.queue, sibling, 'delete sibling cron');
  const siblingDelete = last(
    await runtime.observe(sibling).engine.getMessages(),
  ).parts.find(isToolUIPart);
  assert.equal(siblingDelete?.state, 'output-error');
  assert.equal(scheduler.wakes.has(ownerWake.id), true);

  while (h.queue.turns.length > 0) await h.queue.runNext();
  await runTurn(runtime, h.queue, root, 'list root cron');
  const rootList = last(
    await runtime.observe(root).engine.getMessages(),
  ).parts.find(isToolUIPart);
  assert.deepEqual(rootList?.output, { jobs: [] });
});

test('resume ignores scheduling metadata while scheduling tools fail closed', async () => {
  const scheduler = new RecordingWakeScheduler();
  using h = disposableHarness();
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(
        new Map([['list malformed', { name: 'CronList', input: {} }]]),
        [],
      ),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack22 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: [
      conversationSchedulingCapabilities.scheduler.bind(scheduler),
      conversationSchedulingCapabilities.timezone.bind('UTC'),
      conversationSchedulingCapabilities.clock.bind(
        createClock(Date.UTC(2026, 0, 1)),
      ),
    ],
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack22);
  const conversation = { chatId: 'malformed-state', userId: 'user-1' };
  await runtime.createSession(conversation);
  await h.store.updateChat(conversation.chatId, ({ metadata }) => ({
    metadata: {
      ...metadata,
      zukhruf: {
        ...storedZukhruf(metadata),
        scheduling: { version: 99, cron: {} },
      },
    },
  }));
  const warnings: string[] = [];
  const record = (warning: Error) => {
    warnings.push(warning.message);
  };
  process.on('warning', record);
  try {
    await using _worker = await runtime.work();
    assert.equal(await runtime.observe(conversation).resume(), null);
    await runTurn(runtime, h.queue, conversation, 'list malformed');
    // process.emitWarning emits on the next tick.
    await setImmediate();
  } finally {
    process.off('warning', record);
  }
  const listed = last(
    await runtime.observe(conversation).engine.getMessages(),
  ).parts.find(isToolUIPart);
  assert.deepStrictEqual(
    {
      list: listed?.state,
      warnings: warnings.filter((warning) =>
        warning.includes('Invalid metadata.zukhruf.scheduling state'),
      ),
      failed: h.settleQueues.failed,
    },
    {
      list: 'output-error',
      warnings: [
        'Settle follow-up "conversation-scheduling" failed and will not be retried: Invalid metadata.zukhruf.scheduling state',
      ],
      failed: [],
    },
  );
});

test('CronCreate rejects six-field and unreachable expressions', async () => {
  const scheduler = new RecordingWakeScheduler();
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'six fields',
      {
        name: 'CronCreate',
        input: { cron: '0 */5 * * * *', prompt: 'invalid syntax' },
      },
    ],
    [
      'unreachable',
      {
        name: 'CronCreate',
        input: { cron: '0 0 31 2 *', prompt: 'no occurrence' },
      },
    ],
    [
      'missing dynamic reason',
      {
        name: 'ScheduleWakeup',
        input: { delaySeconds: 60, prompt: 'missing reason' },
      },
    ],
  ]);
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, []),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack23 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: [
      conversationSchedulingCapabilities.scheduler.bind(scheduler),
      conversationSchedulingCapabilities.timezone.bind('UTC'),
      conversationSchedulingCapabilities.clock.bind(
        createClock(Date.UTC(2026, 0, 1)),
      ),
    ],
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack23);
  const conversation = { chatId: 'invalid-cron', userId: 'user-1' };
  await using _worker = await runtime.work();
  await runTurn(runtime, h.queue, conversation, 'six fields');
  await runTurn(runtime, h.queue, conversation, 'unreachable');
  await runTurn(runtime, h.queue, conversation, 'missing dynamic reason');
  assert.equal(scheduler.wakes.size, 0);
  const errors = (await runtime.observe(conversation).engine.getMessages())
    .flatMap(({ parts }) => parts.filter(isToolUIPart))
    .filter(({ state }) => state === 'output-error');
  assert.equal(errors.length, 3);
});

test('CronCreate enforces the 50-definition conversation cap', async () => {
  const scheduler = new RecordingWakeScheduler();
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'create fifty first',
      {
        name: 'CronCreate',
        input: { cron: '*/5 * * * *', prompt: 'over capacity' },
      },
    ],
  ]);
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, []),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack24 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: [
      conversationSchedulingCapabilities.scheduler.bind(scheduler),
      conversationSchedulingCapabilities.timezone.bind('UTC'),
      conversationSchedulingCapabilities.clock.bind(
        createClock(Date.UTC(2026, 0, 1)),
      ),
    ],
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack24);
  const conversation = { chatId: 'cron-cap', userId: 'user-1' };
  await runtime.createSession(conversation);
  const now = Date.UTC(2026, 0, 1);
  const cron = Object.fromEntries(
    Array.from({ length: 50 }, (_, index) => {
      const id = crypto.randomUUID();
      return [
        id,
        {
          id,
          expression: '*/5 * * * *',
          prompt: `job ${index}`,
          recurring: true,
          timezone: 'UTC',
          createdAt: now,
          expiresAt: now + 7 * 24 * 60 * 60 * 1_000,
          nextRunAt: now + 60_000,
          generation: 1,
        },
      ];
    }),
  );
  await h.store.updateChat(conversation.chatId, ({ metadata }) => ({
    metadata: {
      ...metadata,
      zukhruf: {
        ...storedZukhruf(metadata),
        scheduling: { cron },
      },
    },
  }));
  await using _worker = await runtime.work();
  assert.equal(scheduler.wakes.size, 0);

  await runTurn(runtime, h.queue, conversation, 'create fifty first');
  assert.equal(scheduler.wakes.size, 0);
  const result = last(
    await runtime.observe(conversation).engine.getMessages(),
  ).parts.find(isToolUIPart);
  assert.equal(result?.state, 'output-error');
});

test('a dynamic wake remains usable across a context-store restart', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'zukhruf-dynamic-restart-',
  );
  const databasePath = join(directory.path, 'context.sqlite');
  const firstDatabase = open(databasePath);
  SqliteContextStore.declaration.apply(firstDatabase, { rows: 'keep' });
  SqliteContextStore.searchDeclaration.apply(firstDatabase, {
    rows: 'replace',
  });
  const firstStore = new SqliteContextStore(firstDatabase);
  await using wakes = await wakeQueue(Date.UTC(2026, 0, 1));
  using h = disposableHarness(firstStore);
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'schedule persistent dynamic',
      {
        name: 'ScheduleWakeup',
        input: {
          delaySeconds: 60,
          reason: 'survive restart',
          prompt: 'restarted dynamic prompt',
        },
      },
    ],
  ]);
  const seenUserText: string[] = [];
  const declaration = defineAgent({
    name: 'root',
    model: toolModel(commands, seenUserText),
    sandbox: buildSandbox(),
    instructions: [],
    plugins: [conversationScheduling()],
  });
  const conversation = { chatId: 'dynamic-file-restart', userId: 'user-1' };
  const firstRuntimeSetup = new AgentRuntime(declaration);
  const firstRuntimeStack3 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const firstRuntime = await firstRuntimeSetup.initialize(firstRuntimeStack3);
  const firstWorker = await firstRuntime.work();
  await runTurn(
    firstRuntime,
    h.queue,
    conversation,
    'schedule persistent dynamic',
  );
  await firstWorker[Symbol.asyncDispose]();
  firstDatabase.close();

  using secondDatabase = open(databasePath);
  const restartedSetup = new AgentRuntime(declaration);
  const restartedStack2 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      ...h,
      store: new SqliteContextStore(secondDatabase),
    }),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const restarted = await restartedSetup.initialize(restartedStack2);
  await using _restartedWorker = await restarted.work();
  const pending = await wakes.pending();
  assert.equal(pending.length, 1);
  await wakes.deliver(pending[0], t.signal);
  await h.queue.runNext();
  assert.equal(seenUserText.at(-1), 'restarted dynamic prompt');
});

test('a cron wake remains usable across a context-store restart', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'zukhruf-scheduling-restart-',
  );
  const databasePath = join(directory.path, 'context.sqlite');
  const firstDatabase = open(databasePath);
  SqliteContextStore.declaration.apply(firstDatabase, { rows: 'keep' });
  SqliteContextStore.searchDeclaration.apply(firstDatabase, {
    rows: 'replace',
  });
  const firstStore = new SqliteContextStore(firstDatabase);
  await using wakes = await wakeQueue(Date.UTC(2026, 0, 1));
  using h = disposableHarness(firstStore);
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'create restart cron',
      {
        name: 'CronCreate',
        input: { cron: '* * * * *', prompt: 'catch-up prompt' },
      },
    ],
  ]);
  const seenUserText: string[] = [];
  const declaration = defineAgent({
    name: 'root',
    model: toolModel(commands, seenUserText),
    sandbox: buildSandbox(),
    instructions: [],
    plugins: [conversationScheduling()],
  });
  const conversation = { chatId: 'file-restart', userId: 'user-1' };
  const firstRuntimeSetup = new AgentRuntime(declaration);
  const firstRuntimeStack4 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const firstRuntime = await firstRuntimeSetup.initialize(firstRuntimeStack4);
  const firstWorker = await firstRuntime.work();
  await runTurn(firstRuntime, h.queue, conversation, 'create restart cron');
  await firstWorker[Symbol.asyncDispose]();
  firstDatabase.close();

  using restartedDatabase = open(databasePath);
  const restartedStore = new SqliteContextStore(restartedDatabase);
  const restartedSetup = new AgentRuntime(declaration);
  const restartedStack3 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      ...h,
      store: restartedStore,
    }),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const restarted = await restartedSetup.initialize(restartedStack3);
  await using _restartedWorker = await restarted.work();
  const pending = await wakes.pending();
  assert.equal(pending.length, 1);
  const [persisted] = pending;

  await wakes.deliver(persisted, t.signal);
  assert.equal(h.queue.turns.length, 1);
  const [successor] = await wakes.pending();
  assert.ok(successor.runAt.getTime() > persisted.runAt.getTime());
  await h.queue.runNext();
  assert.equal(
    seenUserText.filter((text) => text === 'catch-up prompt').length,
    1,
  );
});

test('a recurring cron does not fire when its first occurrence is beyond its seven-day expiry', async (t) => {
  await using wakes = await wakeQueue(Date.parse('2026-08-13T00:00:00Z'));
  using h = disposableHarness();
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'create sparse cron',
      {
        name: 'CronCreate',
        input: { cron: '0 0 1 * *', prompt: 'expired monthly prompt' },
      },
    ],
    ['list sparse cron', { name: 'CronList', input: {} }],
  ]);
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: toolModel(commands, []),
      sandbox: buildSandbox(),
      instructions: [],
      plugins: [conversationScheduling()],
    }),
  );
  const runtimeStack25 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack25);
  const conversation = { chatId: 'sparse-expiry', userId: 'user-1' };
  await using _worker = await runtime.work();
  await runTurn(runtime, h.queue, conversation, 'create sparse cron');
  const [wake] = await wakes.pending();
  assert.ok(
    wake.runAt.getTime() > wakes.clock.now() + 7 * 24 * 60 * 60 * 1_000,
  );

  await wakes.deliver(wake, t.signal);
  assert.deepEqual(h.queue.turns, []);

  await runTurn(runtime, h.queue, conversation, 'list sparse cron');
  const result = last(
    await runtime.observe(conversation).engine.getMessages(),
  ).parts.find(isToolUIPart);
  assert.deepEqual(result?.output, { jobs: [] });
});

test('a duplicate delivery that claims after the first one dispatched keeps the wakeup its turn scheduled', async (t) => {
  await using wakes = await wakeQueue(Date.UTC(2026, 0, 1));
  const store = new PausableStore();
  using h = disposableHarness(store);
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'schedule check',
      {
        name: 'ScheduleWakeup',
        input: { delaySeconds: 60, reason: 'first', prompt: 'first check' },
      },
    ],
    [
      'first check',
      {
        name: 'ScheduleWakeup',
        input: { delaySeconds: 600, reason: 'next', prompt: 'next check' },
      },
    ],
  ]);
  const seenUserText: string[] = [];
  const declaration = defineAgent({
    name: 'root',
    model: toolModel(commands, seenUserText),
    sandbox: buildSandbox(),
    instructions: [],
    plugins: [conversationScheduling()],
  });
  const stack = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const firstRuntime = await new AgentRuntime(declaration).initialize(stack);
  const secondRuntime = await new AgentRuntime(declaration).initialize(stack);
  const conversation = { chatId: 'late-claim', userId: 'user-1' };
  await using _firstWorker = await firstRuntime.work();
  await using _secondWorker = await secondRuntime.work();
  await runTurn(firstRuntime, h.queue, conversation, 'schedule check');
  const [wake] = await wakes.pending();

  // The first delivery outlasts its limit before it reads the wake's state, so
  // pg-boss gives the wake to the other runtime, which reads the state while
  // the wake is unclaimed and is held as it goes to claim it.
  using firstDelivery = h.queue.pauseNextActivityRead();
  await wakes.passTo(wake.runAt);
  await untilAborted(firstDelivery.started, t.signal);
  await wakes.passTo(
    new Date(wake.runAt.getTime() + DELIVERY_LIMIT_SECONDS * 1_000),
  );
  const { retryAt } = await wakes.failed(wake.id, t.signal);
  using secondClaim = store.pauseNextUpdate();
  await wakes.passTo(retryAt);
  await untilAborted(secondClaim.started, t.signal);

  firstDelivery.release();
  await waitFor(
    () => assert.deepStrictEqual(wakes.scheduler.outcomes, ['done']),
    { signal: t.signal },
  );
  await h.queue.runNext();
  const next = (await wakes.pending()).find(({ id }) => id !== wake.id);
  assert.ok(next);
  const scheduled = dynamicState(
    (await store.getChat(conversation.chatId))?.metadata,
  );
  assert.partialDeepStrictEqual(scheduled, { prompt: 'next check' });

  secondClaim.release();
  await waitFor(
    () => assert.deepStrictEqual(wakes.scheduler.outcomes, ['done', 'done']),
    { signal: t.signal },
  );
  assert.deepStrictEqual(
    dynamicState((await store.getChat(conversation.chatId))?.metadata),
    scheduled,
    'the late claim finds its wake dispatched and changes nothing',
  );
  assert.deepStrictEqual(h.queue.turns, []);

  await wakes.deliver(next, t.signal);
  await h.queue.runNext();
  assert.deepStrictEqual(seenUserText, [
    // The model is called again after its tool ran.
    'schedule check',
    'schedule check',
    'first check',
    'first check',
    'next check',
  ]);
});

test('duplicate wake delivery across runtimes advances PostgreSQL state once', async (t) => {
  await using container = await testPostgres.database();

  await PostgresContextStore.declaration().apply(
    new NodePostgresQueryable(container.pool()),
    { rows: 'keep' },
  );
  const firstStore = await PostgresContextStore.open({
    pool: container.pool(),
  });
  const secondStore = await PostgresContextStore.open({
    pool: container.pool(),
  });
  await using wakes = await wakeQueue(Date.UTC(2026, 0, 1));
  using h = disposableHarness(firstStore);
  const commands = new Map<string, { name: string; input: unknown }>([
    [
      'schedule postgres duplicate',
      {
        name: 'ScheduleWakeup',
        input: {
          delaySeconds: 60,
          reason: 'concurrency proof',
          prompt: 'postgres scheduled prompt',
        },
      },
    ],
  ]);
  const seenUserText: string[] = [];
  const declaration = defineAgent({
    name: 'root',
    model: toolModel(commands, seenUserText),
    sandbox: buildSandbox(),
    instructions: [],
    plugins: [conversationScheduling()],
  });
  const firstRuntimeSetup = new AgentRuntime(declaration);
  const firstRuntimeStack5 = defineStack(async () => ({
    storage: new ControlledAgentStorage(h),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const firstRuntime = await firstRuntimeSetup.initialize(firstRuntimeStack5);
  const secondRuntimeSetup = new AgentRuntime(declaration);
  const secondRuntimeStack = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      ...h,
      store: secondStore,
    }),
    clock: globalThis,
    bindings: wakes.bindings('UTC'),
  }));
  const secondRuntime = await secondRuntimeSetup.initialize(secondRuntimeStack);
  const conversation = {
    chatId: 'postgres-duplicate',
    userId: 'user-1',
  };
  const firstWorker = await firstRuntime.work();
  let secondWorker: AsyncDisposable | undefined;
  try {
    await runTurn(
      firstRuntime,
      h.queue,
      conversation,
      'schedule postgres duplicate',
    );
    secondWorker = await secondRuntime.work();
    const [wake] = await wakes.pending();
    // The first delivery outlasts its limit, so pg-boss gives the wake to the
    // other runtime while the first one still runs.
    using first = h.queue.pauseNextActivityRead();
    using second = h.queue.pauseNextActivityRead();
    await wakes.passTo(wake.runAt);
    await untilAborted(first.started, t.signal);
    await wakes.passTo(
      new Date(wake.runAt.getTime() + DELIVERY_LIMIT_SECONDS * 1_000),
    );
    const { retryAt } = await wakes.failed(wake.id, t.signal);
    await wakes.passTo(retryAt);
    await untilAborted(second.started, t.signal);
    first.release();
    second.release();
    await waitFor(
      () => assert.deepStrictEqual(wakes.scheduler.outcomes, ['done', 'done']),
      { signal: t.signal },
    );
    await wakes.delivered(wake.id, t.signal);
    assert.equal(h.queue.turns.length, 1);

    await h.queue.runNext();
    assert.equal(
      seenUserText.filter((text) => text === 'postgres scheduled prompt')
        .length,
      1,
    );
    const chat = await secondStore.getChat(conversation.chatId);
    assert.equal(dynamicState(chat?.metadata), undefined);
  } finally {
    await secondWorker?.[Symbol.asyncDispose]();
    await firstWorker[Symbol.asyncDispose]();
  }
});
