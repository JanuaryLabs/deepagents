import { Latch, untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { describe, test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';
import { DockerTestbed } from '@zukhruf/testing/docker';
import { Postgres, type PostgresDatabase } from '@zukhruf/testing/postgres';
import { type UIMessage, type UIMessageChunk, isToolUIPart } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { PgBoss } from 'pg-boss';
import { z } from 'zod';

import {
  type AdmissionScope,
  type AgentHost,
  AgentRuntime,
  AgentStorage,
  type AgentTree,
  EmbeddedAgentStorage,
  PostgresAgentStorage,
  type SandboxIdleWake,
  type Wake,
  WakeScheduler,
  defineAgent,
  defineSandbox,
  defineStack,
} from '@deepagents/agent';
import { uploads } from '@deepagents/agent/uploads';
import {
  type SandboxContext,
  type StoppableSandboxEnvironment,
} from '@deepagents/sandbox';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';
import {
  MessageDeliveryModes,
  createInterAgentCommunication,
} from '@deepagents/team';

import { deliveredLater } from '../testing/delivered-later.fixture.ts';
import {
  textResult,
  toolCallResult,
} from '../testing/stream-results.fixture.ts';
import { userTurn } from '../testing/user-turn.fixture.ts';

/** Installs the storage in its directory, as a host does before the first open, then opens it. */
async function openEmbeddedStorage(
  options: Parameters<typeof EmbeddedAgentStorage.open>[0],
) {
  await EmbeddedAgentStorage.install(options);
  return EmbeddedAgentStorage.open(options);
}

/** Installs the storage's tables on the pool, as a host does at deploy, then opens it. */
async function openPostgresStorage(
  options: Parameters<typeof PostgresAgentStorage.open>[0],
) {
  await PostgresAgentStorage.install(options);
  return PostgresAgentStorage.open(options);
}

const testbed = new DockerTestbed({ environment: process.env });
const testPostgres = new Postgres({ environment: process.env });

/** The idle wakes' queue, named after the storages' default turn queue. */
const IDLE_QUEUE = 'zukhruf-turns-sandbox-idle';

const conversation = { chatId: 'chat', userId: 'owner' };

/** The uploads plugin's directory, and the chat's scope in it. */
const UPLOADS = '/workspace/uploads';
const uploadScope = {
  userId: conversation.userId,
  sessionId: conversation.chatId,
};

/** One worker process's storage on the database, with its own pool and pg-boss. */
async function postgresStorage(
  resources: AsyncDisposableStack,
  database: PostgresDatabase,
) {
  // pg-boss gives up a connect after 10 s of its own, and a loaded shared
  // server can take longer to accept one: like the pool's, its connects
  // wait until the test's limit.
  const boss = new PgBoss({
    connectionString: database.connectionString,
    connectionTimeoutMillis: 0,
  });
  boss.on('error', () => {});
  await boss.start();
  resources.defer(() => boss.stop({ graceful: false }));
  const storage = resources.use(
    await openPostgresStorage({ pool: database.pool(), boss }),
  );
  return { storage, boss };
}

/** A storage and the pg-boss its turn queue and idle wakes run on. */
const storages = [
  {
    name: 'embedded',
    open: async (resources: AsyncDisposableStack) => {
      const directory = resources.use(
        await new TemporaryFiles().directory('zukhruf-'),
      );
      const storage = resources.use(
        await openEmbeddedStorage({ directory: directory.path }),
      );
      return { storage, boss: storage.boss };
    },
  },
  {
    name: 'postgres',
    open: async (resources: AsyncDisposableStack) =>
      postgresStorage(resources, resources.use(await testPostgres.database())),
  },
] satisfies {
  name: string;
  open(
    resources: AsyncDisposableStack,
  ): Promise<{ storage: AgentStorage; boss: PgBoss }>;
}[];

/**
 * A chat environment of its own namespace, as one worker process builds it.
 * Each test awaits the engine itself: a rejection while the file loads would
 * end its process with no test reported.
 */
async function chatEnvironment(namespace: string) {
  return new DockerSandboxEnvironment({
    namespace,
    container: await testbed.defaults(),
  });
}

/** A turn's command, which the model calls for only once `after` settles. */
interface HeldCommand {
  command: string;
  after: Promise<unknown>;
}

/** Runs the next of `commands` in the chat's container on each turn, then answers. */
function bashEachTurn(...commands: (string | HeldCommand)[]) {
  const pending = [...commands];
  return new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      if (prompt.at(-1)?.role === 'tool') return textResult('done');
      const next = pending.shift();
      if (next === undefined) {
        assert.fail('the test scripts a command for every turn');
      }
      const command = typeof next === 'string' ? next : next.command;
      if (typeof next !== 'string') await next.after;
      return toolCallResult({
        toolCallId: crypto.randomUUID(),
        toolName: 'bash',
        input: JSON.stringify({ command, reasoning: 'the scripted command' }),
      });
    },
  });
}

/** The bash tool's settled output in a turn's stream. */
async function bashOutput(turn: { stream: ReadableStream<UIMessageChunk> }) {
  for (const chunk of await Array.fromAsync(turn.stream)) {
    if (chunk.type === 'tool-output-available') {
      return { type: chunk.type, output: chunk.output, errorText: undefined };
    }
    if (chunk.type === 'tool-output-error') {
      return {
        type: chunk.type,
        output: undefined,
        errorText: chunk.errorText,
      };
    }
  }
  return undefined;
}

/**
 * How a turn that should pause for an approval ended: the tool call its
 * approval request names, or the error a failed turn streamed instead.
 */
async function approvalRequest(turn: {
  stream: ReadableStream<UIMessageChunk>;
}) {
  const chunks = await Array.fromAsync(turn.stream);
  const failure = chunks.find((chunk) => chunk.type === 'error');
  if (failure) return { type: failure.type, errorText: failure.errorText };
  const request = chunks.find(
    (chunk) => chunk.type === 'tool-approval-request',
  );
  const call = chunks.find(
    (chunk) =>
      chunk.type === 'tool-input-available' &&
      chunk.toolCallId === request?.toolCallId,
  );
  return {
    type: request?.type,
    toolName: call?.type === 'tool-input-available' ? call.toolName : undefined,
  };
}

const bashSucceeded = (stdout: string) => ({
  type: 'tool-output-available',
  output: { stdout, stderr: '', exitCode: 0 },
  errorText: undefined,
});

/** The containers of the namespace, or of one chat in it, by their labels. */
async function namespaceContainers(namespace: string, chatId?: string) {
  const client = await testbed.client();
  return client.containers.list({
    all: true,
    filters: {
      label: [
        `deepagents.sandbox.namespace=${namespace}`,
        ...(chatId === undefined ? [] : [`deepagents.sandbox.chat=${chatId}`]),
      ],
    },
  });
}

/** The one container of the chat in the namespace, found by its labels. */
async function chatContainer(namespace: string, chatId = conversation.chatId) {
  const containers = await namespaceContainers(namespace, chatId);
  const summary = containers.at(0);
  const others = containers.slice(1);
  assert.ok(summary, 'the chat has a container');
  assert.notEqual(summary.Id, '');
  assert.deepStrictEqual(others, [], 'the chat has one container');
  const found = await (await testbed.client()).containers.find(summary.Id);
  assert.ok(found, `container ${summary.Id} exists`);
  return found;
}

/** Removes every container of the test's namespace, by its label. */
async function removeNamespace(namespace: string): Promise<void> {
  const client = await testbed.client();
  for (const { Id } of await namespaceContainers(namespace)) {
    const container = await client.containers.find(Id);
    // Unpausing a running container fails with Docker's generic 500, so the
    // container's own state decides.
    if ((await container?.inspect())?.State?.Paused) await container?.unpause();
    await container?.remove({ force: true });
  }
}

async function containerStatus(namespace: string) {
  return (await (await chatContainer(namespace)).inspect()).State?.Status;
}

/** The time of an engine event. */
const dieEventSchema = z.looseObject({ timeNano: z.number().optional() });

/** The die events of the chat's container in the namespace, from now on. */
async function dieEvents(namespace: string, chatId: string, t: TestContext) {
  return (await testbed.client()).watch({
    filters: {
      type: ['container'],
      event: ['die'],
      label: [
        `deepagents.sandbox.namespace=${namespace}`,
        `deepagents.sandbox.chat=${chatId}`,
      ],
    },
    signal: t.signal,
  });
}

/**
 * Until disposed, names in the test's report what the test still waits for
 * when the test's limit ends the wait: the runner reports only the timeout,
 * not the rejection of the wait it ended.
 */
function reportAtLimit(t: TestContext, waitingFor: () => string): Disposable {
  const report = () =>
    t.diagnostic(`at the test's limit, still waiting for ${waitingFor()}`);
  t.signal.addEventListener('abort', report, { once: true });
  return {
    [Symbol.dispose]: () => t.signal.removeEventListener('abort', report),
  };
}

/**
 * Waits until `check` passes, as waitFor does; at the test's limit it names
 * what the test waits for and why the last check failed.
 */
async function waitUntil<T>(
  t: TestContext,
  waitingFor: string,
  check: () => T | Promise<T>,
  options: { interval?: number } = {},
): Promise<T> {
  let lastFailure = 'no check ran';
  using _ = reportAtLimit(
    t,
    () => `${waitingFor}; the last check: ${lastFailure}`,
  );
  return await waitFor(
    async () => {
      try {
        return await check();
      } catch (error) {
        lastFailure = Error.isError(error) ? error.message : String(error);
        throw error;
      }
    },
    { signal: t.signal, ...options },
  );
}

/** Waits for the next of the die events; no stop may ever come. */
async function nextDie(
  events: Awaited<ReturnType<typeof dieEvents>>,
  t: TestContext,
  waitingFor: string,
) {
  using _ = reportAtLimit(t, () => waitingFor);
  const die: unknown = await events.find(() => true);
  assert.notEqual(
    die,
    undefined,
    'the stream of events ended before the container stopped',
  );
}

/**
 * Waits until the chat's container in the namespace has stopped. The stream of
 * die events opens before the one read of its status, so a stop before the
 * open leaves it exited and a stop after the open comes on the stream.
 */
async function containerExited(
  namespace: string,
  t: TestContext,
  chatId = conversation.chatId,
) {
  const events = await dieEvents(namespace, chatId, t);
  try {
    const { State } = await (await chatContainer(namespace, chatId)).inspect();
    if (State?.Status !== 'exited') {
      await nextDie(
        events,
        t,
        `the container of chat ${chatId} in ${namespace} to stop, ${State?.Status ?? 'in no state'} when the wait began`,
      );
    }
  } finally {
    events.destroy();
  }
  const { State } = await (await chatContainer(namespace, chatId)).inspect();
  assert.equal(State?.Status, 'exited');
}

async function idleJobStates(boss: PgBoss) {
  return (await boss.findJobs(IDLE_QUEUE)).map(({ state }) => state);
}

/**
 * Waits until the idle queue holds no stop in 'created': every stop has been
 * delivered or cancelled. At the test's limit it names the stops still armed.
 */
function armedStopsGone(boss: PgBoss, t: TestContext) {
  return waitUntil(t, 'no stop armed on the idle queue', async () => {
    const armed = (await boss.findJobs<SandboxIdleWake>(IDLE_QUEUE))
      .filter(({ state }) => state === 'created')
      .map(
        ({ id, data, startAfter }) =>
          `${id} of chat ${data.conversation.chatId}, turn ${data.turnId ?? 'none'}, due ${startAfter.toISOString()}`,
      );
    assert.deepStrictEqual(armed, [], 'stops are still armed');
  });
}

/** Every state the idle queue's jobs are seen in while the test waits `ms`. */
async function idleJobStatesDuring(boss: PgBoss, ms: number, t: TestContext) {
  const seen = new Set<string>();
  let waited = false;
  const watching = waitFor(
    async () => {
      for (const state of await idleJobStates(boss)) seen.add(state);
      assert.ok(waited, 'the test is still waiting');
    },
    { signal: t.signal },
  );
  await deliveredLater(boss, new Date(Date.now() + ms), t.signal);
  waited = true;
  await watching;
  return [...seen];
}

/**
 * How long after its turn finished the stop is due: the settle arms it at the
 * finish of the turn it is keyed on plus the idle time, whenever the settle
 * runs.
 */
async function dueAfterFinish(
  storage: AgentStorage,
  stop: SandboxIdleWake,
  dueAt: Date,
) {
  const turnId = stop.turnId ?? '';
  assert.notEqual(turnId, '', 'the stop is keyed on a turn');
  const finishedAt = (await storage.streams.store.getStream(turnId))
    ?.finishedAt;
  assert.equal(typeof finishedAt, 'number', "the stop's turn has finished");
  return dueAt.getTime() - Number(finishedAt);
}

/** Approves every tool call the chat's head waits on, as a client answers it. */
async function approveHead(host: AgentHost) {
  const head = (await host.observe(conversation).engine.getMessages()).at(-1);
  assert.equal(head?.role, 'assistant');
  const message: UIMessage & { role: 'assistant' } = {
    ...head,
    role: 'assistant',
    parts: head.parts.map((part) =>
      isToolUIPart(part) && part.state === 'approval-requested'
        ? {
            ...part,
            state: 'approval-responded',
            approval: { ...part.approval, approved: true },
          }
        : part,
    ),
  };
  return host.enqueue(conversation, { message, trigger: 'submit-message' });
}

/** Real idle wakes that refuse their first schedule, as an unreachable queue would. */
class FailOnceWakes extends WakeScheduler<SandboxIdleWake> {
  failedSchedules = 0;
  readonly #inner: WakeScheduler<SandboxIdleWake>;

  constructor(inner: WakeScheduler<SandboxIdleWake>) {
    super();
    this.#inner = inner;
  }

  override async schedule(wake: Wake<SandboxIdleWake>) {
    if (this.failedSchedules === 0) {
      this.failedSchedules++;
      throw new Error('idle wake queue unreachable');
    }
    await this.#inner.schedule(wake);
  }

  override cancel(id: string) {
    return this.#inner.cancel(id);
  }

  override consume(handler: (wake: Wake<SandboxIdleWake>) => Promise<void>) {
    return this.#inner.consume(handler);
  }
}

/**
 * Real idle wakes that keep each wake they schedule, so a test reads a stop
 * as it was armed even after a worker has delivered and deleted its job.
 */
class RecordedWakes extends WakeScheduler<SandboxIdleWake> {
  readonly scheduled: Wake<SandboxIdleWake>[] = [];
  protected readonly inner: WakeScheduler<SandboxIdleWake>;

  constructor(inner: WakeScheduler<SandboxIdleWake>) {
    super();
    this.inner = inner;
  }

  override async schedule(wake: Wake<SandboxIdleWake>) {
    await this.inner.schedule(wake);
    this.scheduled.push(wake);
  }

  override cancel(id: string) {
    return this.inner.cancel(id);
  }

  override consume(handler: (wake: Wake<SandboxIdleWake>) => Promise<void>) {
    return this.inner.consume(handler);
  }

  /** The `nth` stop armed, counted from 0, once it is scheduled. */
  armed(t: TestContext, nth = 0) {
    return waitUntil(t, `stop ${nth} to be armed`, () => {
      const stop = this.scheduled.at(nth);
      assert.ok(stop, `${this.scheduled.length} stops are armed`);
      return stop;
    });
  }
}

/**
 * Real idle wakes that hold each stop the runtime arms until the test
 * releases it into the queue, so the test, not the clock, decides when a stop
 * can be delivered: a stop held past its due time is delivered at once on its
 * release. A held stop is not in the queue yet, so a cancel before its release
 * finds nothing to cancel, as a cancel that loses to a late delivery does.
 */
class HeldWakes extends RecordedWakes {
  readonly #delivered: string[] = [];
  /** The ids of the stops the runtime cancelled, in order. */
  readonly cancels: string[] = [];
  /** The ids of the stops whose delivery threw, once per failed attempt. */
  readonly failed: string[] = [];

  override async schedule(wake: Wake<SandboxIdleWake>) {
    this.scheduled.push(wake);
  }

  override cancel(id: string) {
    this.cancels.push(id);
    return this.inner.cancel(id);
  }

  /** Puts the held stop in the queue, due at the time it was armed for. */
  release(wake: Wake<SandboxIdleWake>) {
    return this.inner.schedule(wake);
  }

  override consume(handler: (wake: Wake<SandboxIdleWake>) => Promise<void>) {
    return this.inner.consume(async (wake) => {
      try {
        await handler(wake);
      } catch (error) {
        this.failed.push(wake.id);
        throw error;
      }
      this.#delivered.push(wake.id);
    });
  }

  /** Waits until a worker has handled the stop. */
  async delivered(t: TestContext, wake: Wake<SandboxIdleWake>) {
    using _ = reportAtLimit(
      t,
      () =>
        `the delivery of stop ${wake.id}, due ${wake.runAt.toISOString()}, the stops delivered being [${this.#delivered.join(', ')}]`,
    );
    await waitFor(
      () => assert.ok(this.#delivered.includes(wake.id), 'not delivered yet'),
      { signal: t.signal },
    );
  }

  /** Waits until the runtime has cancelled the stop. */
  async cancelled(t: TestContext, wake: Wake<SandboxIdleWake>) {
    using _ = reportAtLimit(
      t,
      () =>
        `the cancel of stop ${wake.id}, the stops cancelled being [${this.cancels.join(', ')}]`,
    );
    await waitFor(
      () => assert.ok(this.cancels.includes(wake.id), 'not cancelled yet'),
      { signal: t.signal },
    );
  }
}

/** A real storage whose idle wakes are a decorator of its own ones. */
class DecoratedIdleWakesStorage<
  Wakes extends WakeScheduler<SandboxIdleWake>,
> extends AgentStorage {
  readonly sandboxIdleWakes: Wakes;
  readonly #inner: AgentStorage;

  constructor(
    inner: AgentStorage,
    decorate: (wakes: WakeScheduler<SandboxIdleWake>) => Wakes,
  ) {
    super();
    this.#inner = inner;
    this.sandboxIdleWakes = decorate(inner.sandboxIdleWakes);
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

  get deletedConversations() {
    return this.#inner.deletedConversations;
  }

  settleQueue(followUp: string) {
    return this.#inner.settleQueue(followUp);
  }

  admit<T>(
    tree: AgentTree,
    work: (scope: AdmissionScope) => Promise<T>,
  ): Promise<T> {
    return this.#inner.admit(tree, work);
  }
}

/**
 * Real idle wakes that hold each stop the runtime arms until the test opens
 * the gate, then schedule it: a settle stays in the middle of arming its stop
 * for as long as the test needs.
 */
class GatedWakes extends RecordedWakes {
  /** The stops the runtime began to arm, in order. */
  readonly arming: Wake<SandboxIdleWake>[] = [];
  readonly gate = new Latch();

  override async schedule(wake: Wake<SandboxIdleWake>) {
    this.arming.push(wake);
    await this.gate.wait();
    await super.schedule(wake);
  }
}

/** A real chat environment whose first stop fails, as an engine that is briefly unreachable does. */
class FailOnceStopEnvironment implements StoppableSandboxEnvironment {
  failedStops = 0;
  readonly #inner: StoppableSandboxEnvironment;

  constructor(inner: StoppableSandboxEnvironment) {
    this.#inner = inner;
  }

  open(chat: SandboxContext) {
    return this.#inner.open(chat);
  }

  resume(chat: SandboxContext) {
    return this.#inner.resume(chat);
  }

  delete(chat: SandboxContext) {
    return this.#inner.delete(chat);
  }

  async stop(chat: SandboxContext) {
    if (this.failedStops === 0) {
      this.failedStops++;
      throw new Error('docker engine unreachable');
    }
    await this.#inner.stop(chat);
  }
}

void describe.each(storages, ({ name, open }) =>
  describe(name, () => {
    test(`${name}: a chat's container keeps running for idleTimeoutMs after the chat goes idle, then stops, and the next turn runs in it, started again with its files`, async (t) => {
      const namespace = `idle-${crypto.randomUUID()}`;
      try {
        await using resources = new AsyncDisposableStack();
        const { storage } = await open(resources);
        const root = defineAgent({
          name: 'root',
          model: bashEachTurn(
            'echo kept > note.txt && hostname',
            'cat note.txt && hostname',
          ),
          instructions: [],
          sandbox: defineSandbox(await chatEnvironment(namespace), {
            idleTimeoutMs: 4_000,
          }),
        });
        const held = new DecoratedIdleWakesStorage(
          storage,
          (wakes) => new HeldWakes(wakes),
        );
        await using host = await new AgentRuntime(root).initialize(
          defineStack(async () => ({ storage: held, clock: globalThis })),
        );
        await host.work();

        const first = await bashOutput(
          await host.enqueue(conversation, userTurn('turn-1', 'first')),
        );
        const container = await chatContainer(namespace);
        // Held, so its window cannot pass before the test looks.
        const stop = await held.sandboxIdleWakes.armed(t);
        const afterTurn = await containerStatus(namespace);
        const due = await dueAfterFinish(storage, stop.data, stop.runAt);
        await held.sandboxIdleWakes.release(stop);
        await containerExited(namespace, t);
        const second = await bashOutput(
          await host.enqueue(conversation, userTurn('turn-2', 'second')),
        );

        const hostname = `${container.id.slice(0, 12)}\n`;
        assert.deepStrictEqual(
          {
            afterTurn,
            dueAfterFinish: due,
            turns: [first, second],
            container: (await chatContainer(namespace)).id,
          },
          {
            afterTurn: 'running',
            dueAfterFinish: 4_000,
            turns: [
              bashSucceeded(hostname),
              bashSucceeded(`kept\n${hostname}`),
            ],
            container: container.id,
          },
        );
      } finally {
        await removeNamespace(namespace);
      }
    });

    test(`${name}: a stop due for a chat's earlier turn, delivered once a later turn has settled, leaves its container running, and the later turn's own window stops it`, async (t) => {
      const namespace = `later-${crypto.randomUUID()}`;
      try {
        await using resources = new AsyncDisposableStack();
        const { storage } = await open(resources);
        const root = defineAgent({
          name: 'root',
          model: bashEachTurn('hostname', 'hostname'),
          instructions: [],
          sandbox: defineSandbox(await chatEnvironment(namespace), {
            idleTimeoutMs: 10_000,
          }),
        });
        const held = new DecoratedIdleWakesStorage(
          storage,
          (wakes) => new HeldWakes(wakes),
        );
        await using host = await new AgentRuntime(root).initialize(
          defineStack(async () => ({ storage: held, clock: globalThis })),
        );
        await host.work();

        await bashOutput(
          await host.enqueue(conversation, userTurn('turn-1', 'first')),
        );
        // Held back until the later turn settles, as a slow or repeated
        // delivery of the earlier turn's stop would arrive.
        const earlier = await held.sandboxIdleWakes.armed(t, 0);
        await bashOutput(
          await host.enqueue(conversation, userTurn('turn-2', 'second')),
        );
        const later = await held.sandboxIdleWakes.armed(t, 1);
        await held.sandboxIdleWakes.release(earlier);
        await held.sandboxIdleWakes.delivered(t, earlier);
        const afterEarlier = await containerStatus(namespace);
        await held.sandboxIdleWakes.release(later);
        await containerExited(namespace, t);

        assert.deepStrictEqual(
          {
            afterEarlier,
            laterOnItsOwnTurn: later.data.turnId !== earlier.data.turnId,
            laterDueAfterFinish: await dueAfterFinish(
              storage,
              later.data,
              later.runAt,
            ),
          },
          {
            afterEarlier: 'running',
            laterOnItsOwnTurn: true,
            laterDueAfterFinish: 10_000,
          },
        );
      } finally {
        await removeNamespace(namespace);
      }
    });

    test(`${name}: a stop that falls due while the chat's next turn waits in the queue leaves its container running`, async (t) => {
      const namespace = `queued-${crypto.randomUUID()}`;
      const other = { chatId: 'other', userId: 'owner' };
      const release: PromiseWithResolvers<void> = Promise.withResolvers();
      try {
        await using resources = new AsyncDisposableStack();
        const { storage } = await open(resources);
        const root = defineAgent({
          name: 'root',
          // The turns run one at a time, in this order: the chat's first,
          // the other chat's, held until the test releases it, then the
          // chat's second.
          model: bashEachTurn(
            'echo first',
            { command: 'echo other', after: release.promise },
            'echo second',
          ),
          instructions: [],
          sandbox: defineSandbox(await chatEnvironment(namespace), {
            idleTimeoutMs: 15_000,
          }),
        });
        const held = new DecoratedIdleWakesStorage(
          storage,
          (wakes) => new HeldWakes(wakes),
        );
        await using host = await new AgentRuntime(root).initialize(
          defineStack(async () => ({ storage: held, clock: globalThis })),
        );
        await host.work({ concurrency: 1 });

        await bashOutput(
          await host.enqueue(conversation, userTurn('turn-1', 'first')),
        );
        const due = await held.sandboxIdleWakes.armed(t);
        const blocking = await host.enqueue(
          other,
          userTurn('other-1', 'other'),
        );
        const queued = await host.enqueue(
          conversation,
          userTurn('turn-2', 'second'),
        );
        // Delivered at its due time, or at once when that has passed, only
        // now that the chat's next turn waits in the queue.
        await held.sandboxIdleWakes.release(due);
        await held.sandboxIdleWakes.delivered(t, due);
        const whileQueued = {
          container: await containerStatus(namespace),
          chat: (await host.observe(conversation).conversationStatus()).type,
        };
        release.resolve();
        const [blocked, second] = await Promise.all([
          bashOutput(blocking),
          bashOutput(queued),
        ]);

        assert.deepStrictEqual(
          { whileQueued, blocked, second },
          {
            whileQueued: { container: 'running', chat: 'active' },
            blocked: bashSucceeded('other\n'),
            second: bashSucceeded('second\n'),
          },
        );
      } finally {
        release.resolve();
        await removeNamespace(namespace);
      }
    });

    test(`${name}: a chat waiting on an approval keeps its container running past idleTimeoutMs with no stop due, and stops once the approved continuation ends`, async (t) => {
      const namespace = `approval-${crypto.randomUUID()}`;
      try {
        await using resources = new AsyncDisposableStack();
        const { storage, boss } = await open(resources);
        const root = defineAgent({
          name: 'root',
          model: bashEachTurn('hostname'),
          instructions: [],
          toolApproval: { bash: 'user-approval' },
          sandbox: defineSandbox(await chatEnvironment(namespace), {
            idleTimeoutMs: 1_000,
          }),
        });
        await using host = await new AgentRuntime(root).initialize(
          defineStack(async () => ({ storage, clock: globalThis })),
        );
        await host.work();

        const paused = await approvalRequest(
          await host.enqueue(conversation, userTurn('turn-1', 'first')),
        );
        assert.deepStrictEqual(paused, {
          type: 'tool-approval-request',
          toolName: 'bash',
        });
        const jobs = await idleJobStatesDuring(boss, 3_000, t);
        const waiting = {
          status: await containerStatus(namespace),
          jobs,
          head: (await host.observe(conversation).conversationStatus()).type,
        };
        const continued = await bashOutput(await approveHead(host));
        await containerExited(namespace, t);

        const container = await chatContainer(namespace);
        assert.deepStrictEqual(
          { waiting, continued },
          {
            waiting: { status: 'running', jobs: [], head: 'active' },
            continued: bashSucceeded(`${container.id.slice(0, 12)}\n`),
          },
        );
      } finally {
        await removeNamespace(namespace);
      }
    });

    test(`${name}: a chat whose container was removed by hand before its idle stop was due settles that stop without a failure or retry, and its next turn runs in a new container`, async (t) => {
      const namespace = `removed-${crypto.randomUUID()}`;
      try {
        await using resources = new AsyncDisposableStack();
        const { storage } = await open(resources);
        const root = defineAgent({
          name: 'root',
          model: bashEachTurn('hostname', 'hostname'),
          instructions: [],
          sandbox: defineSandbox(await chatEnvironment(namespace), {
            idleTimeoutMs: 10_000,
          }),
        });
        const held = new DecoratedIdleWakesStorage(
          storage,
          (wakes) => new HeldWakes(wakes),
        );
        await using host = await new AgentRuntime(root).initialize(
          defineStack(async () => ({ storage: held, clock: globalThis })),
        );
        await host.work();

        await bashOutput(
          await host.enqueue(conversation, userTurn('turn-1', 'first')),
        );
        const removed = await chatContainer(namespace);
        const removedWhile = (await removed.inspect()).State?.Status;
        await removed.remove({ force: true });
        // Released once the container is gone, so the stop meets it missing.
        const stop = await held.sandboxIdleWakes.armed(t);
        await held.sandboxIdleWakes.release(stop);
        await held.sandboxIdleWakes.delivered(t, stop);
        const second = await bashOutput(
          await host.enqueue(conversation, userTurn('turn-2', 'second')),
        );

        const replacement = await chatContainer(namespace);
        assert.deepStrictEqual(
          {
            removedWhile,
            failedDeliveries: held.sandboxIdleWakes.failed,
            second,
            replaced: replacement.id !== removed.id,
          },
          {
            removedWhile: 'running',
            failedDeliveries: [],
            second: bashSucceeded(`${replacement.id.slice(0, 12)}\n`),
            replaced: true,
          },
        );
      } finally {
        await removeNamespace(namespace);
      }
    });

    test(`${name}: a chat's next turn cancels the stop due for its earlier turn, its container keeps running through that turn past the earlier stop's due time, and stops once the later turn has been idle for idleTimeoutMs`, async (t) => {
      const namespace = `cancel-${crypto.randomUUID()}`;
      const looked: PromiseWithResolvers<void> = Promise.withResolvers();
      try {
        await using resources = new AsyncDisposableStack();
        const { storage, boss } = await open(resources);
        const root = defineAgent({
          name: 'root',
          // The later turn runs its command once the earlier stop's due time
          // has passed, so the turn runs past it.
          model: bashEachTurn('hostname', {
            command: 'hostname',
            after: looked.promise,
          }),
          instructions: [],
          sandbox: defineSandbox(await chatEnvironment(namespace), {
            idleTimeoutMs: 20_000,
          }),
        });
        const held = new DecoratedIdleWakesStorage(
          storage,
          (wakes) => new HeldWakes(wakes),
        );
        await using host = await new AgentRuntime(root).initialize(
          defineStack(async () => ({ storage: held, clock: globalThis })),
        );
        await host.work();

        await bashOutput(
          await host.enqueue(conversation, userTurn('turn-1', 'first')),
        );
        // Held, and never released: the later turn's cancel stands for it.
        const earlier = await held.sandboxIdleWakes.armed(t, 0);
        const later = await host.enqueue(
          conversation,
          userTurn('turn-2', 'second'),
        );
        // A stop and a start between the two reads would change StartedAt.
        const beforeLater = (await (await chatContainer(namespace)).inspect())
          .State;
        await held.sandboxIdleWakes.cancelled(t, earlier);
        await deliveredLater(
          boss,
          new Date(earlier.runAt.getTime() + 1_000),
          t.signal,
        );
        looked.resolve();
        const second = await bashOutput(later);
        const afterLater = (await (await chatContainer(namespace)).inspect())
          .State;
        const laterStop = await held.sandboxIdleWakes.armed(t, 1);
        await held.sandboxIdleWakes.release(laterStop);
        await containerExited(namespace, t);

        const container = await chatContainer(namespace);
        const laterDue = await dueAfterFinish(
          storage,
          laterStop.data,
          laterStop.runAt,
        );
        assert.deepStrictEqual(
          {
            cancelledWhileLaterRuns: held.sandboxIdleWakes.cancels,
            whileLaterRuns: {
              statuses: [beforeLater?.Status, afterLater?.Status],
              sameStart: beforeLater?.StartedAt === afterLater?.StartedAt,
            },
            second,
            laterDueAfterFinish: laterDue,
          },
          {
            cancelledWhileLaterRuns: [earlier.id],
            whileLaterRuns: {
              statuses: ['running', 'running'],
              sameStart: true,
            },
            second: bashSucceeded(`${container.id.slice(0, 12)}\n`),
            laterDueAfterFinish: 20_000,
          },
        );
      } finally {
        looked.resolve();
        await removeNamespace(namespace);
      }
    });

    test(`${name}: with idleTimeoutMs 0, a chat's next turn sent once the earlier turn's stop is armed runs to its end, and from then on the container stops exactly once`, async (t) => {
      const namespace = `stale-${crypto.randomUUID()}`;
      try {
        await using resources = new AsyncDisposableStack();
        const { storage, boss } = await open(resources);
        const root = defineAgent({
          name: 'root',
          model: bashEachTurn('hostname', 'hostname'),
          instructions: [],
          sandbox: defineSandbox(await chatEnvironment(namespace), {
            idleTimeoutMs: 0,
          }),
        });
        await using host = await new AgentRuntime(root).initialize(
          defineStack(async () => ({ storage, clock: globalThis })),
        );
        await host.work();

        const first = await bashOutput(
          await host.enqueue(conversation, userTurn('turn-1', 'first')),
        );
        // The earlier stop is armed: still due, or already delivered.
        await waitUntil(
          t,
          "the earlier turn's stop to be armed or delivered",
          async () => {
            if ((await idleJobStates(boss)).length > 0) return;
            assert.equal(await containerStatus(namespace), 'exited');
          },
          { interval: 10 },
        );
        const later = await host.enqueue(
          conversation,
          userTurn('turn-2', 'second'),
        );
        // Opened once the later turn is queued, so a stop that the earlier
        // wake made before that (the chat was idle then) is not counted.
        const dies: z.infer<typeof dieEventSchema>[] = [];
        const dieEvents = await (
          await testbed.client()
        ).watch({
          filters: {
            type: ['container'],
            event: ['die'],
            label: [`deepagents.sandbox.namespace=${namespace}`],
          },
          signal: t.signal,
        });
        let second: Awaited<ReturnType<typeof bashOutput>>;
        try {
          second = await bashOutput(later);
          // Until the die of the exit that the container shows: events come in
          // order, so every earlier die has come too.
          for await (const event of dieEvents) {
            const die = dieEventSchema.parse(event);
            dies.push(die);
            const state = (await (await chatContainer(namespace)).inspect())
              .State;
            const finishedAt = Date.parse(state?.FinishedAt ?? '') * 1e6;
            if (state?.Status === 'exited' && (die.timeNano ?? 0) >= finishedAt)
              break;
          }
        } finally {
          dieEvents.destroy();
        }

        const hostname = `${(await chatContainer(namespace)).id.slice(0, 12)}\n`;
        assert.deepStrictEqual(
          { first, second, dies: dies.length },
          {
            first: bashSucceeded(hostname),
            second: bashSucceeded(hostname),
            dies: 1,
          },
        );
      } finally {
        await removeNamespace(namespace);
      }
    });

    test(`${name}: a plugin's upload to a chat with no turn starts its container, which stops idleTimeoutMs after the upload, and the chat's first turn runs in it, started again, with the uploaded file`, async (t) => {
      const namespace = `borrow-${crypto.randomUUID()}`;
      try {
        await using resources = new AsyncDisposableStack();
        const { storage } = await open(resources);
        const uploaded = uploads({ directory: UPLOADS });
        const root = defineAgent({
          name: 'root',
          model: bashEachTurn(
            `cat ${UPLOADS}/${uploadScope.userId}/${uploadScope.sessionId}/* && hostname`,
          ),
          instructions: [],
          sandbox: defineSandbox(await chatEnvironment(namespace), {
            idleTimeoutMs: 10_000,
          }),
          plugins: [uploaded],
        });
        const held = new DecoratedIdleWakesStorage(
          storage,
          (wakes) => new HeldWakes(wakes),
        );
        await using host = await new AgentRuntime(root).initialize(
          defineStack(async () => ({ storage: held, clock: globalThis })),
        );
        await host.work();

        const uploading = Date.now();
        await host.plugin(uploaded).write(uploadScope, {
          data: new TextEncoder().encode('uploaded\n'),
          mediaType: 'image/png',
        });
        const upload = Date.now();
        // Held, so its window cannot pass before the test looks.
        const stop = await held.sandboxIdleWakes.armed(t);
        const afterUpload = await containerStatus(namespace);
        const container = await chatContainer(namespace);
        const due = stop.runAt.getTime();
        await held.sandboxIdleWakes.release(stop);
        await containerExited(namespace, t);
        const first = await bashOutput(
          await host.enqueue(conversation, userTurn('turn-1', 'first')),
        );

        assert.deepStrictEqual(
          {
            afterUpload,
            dueAfterUpload: due - uploading >= 10_000 && due - upload <= 10_000,
            first,
            container: (await chatContainer(namespace)).id,
          },
          {
            afterUpload: 'running',
            dueAfterUpload: true,
            first: bashSucceeded(`uploaded\n${container.id.slice(0, 12)}\n`),
            container: container.id,
          },
        );
      } finally {
        await removeNamespace(namespace);
      }
    });

    test(`${name}: a plugin's upload to an idle chat moves its stop to idleTimeoutMs after the upload, so its container keeps running past the stop due for the chat's last turn and stops once the upload has been idle that long`, async (t) => {
      const namespace = `reborrow-${crypto.randomUUID()}`;
      try {
        await using resources = new AsyncDisposableStack();
        const { storage, boss } = await open(resources);
        const uploadsPlugin = uploads({ directory: UPLOADS });
        const root = defineAgent({
          name: 'root',
          model: bashEachTurn('hostname'),
          instructions: [],
          sandbox: defineSandbox(await chatEnvironment(namespace), {
            idleTimeoutMs: 30_000,
          }),
          plugins: [uploadsPlugin],
        });
        const held = new DecoratedIdleWakesStorage(
          storage,
          (wakes) => new HeldWakes(wakes),
        );
        await using host = await new AgentRuntime(root).initialize(
          defineStack(async () => ({ storage: held, clock: globalThis })),
        );
        await host.work();

        await bashOutput(
          await host.enqueue(conversation, userTurn('turn-1', 'first')),
        );
        const settled = await held.sandboxIdleWakes.armed(t, 0);
        // In the queue, so only the upload's cancel keeps it from stopping
        // the container.
        await held.sandboxIdleWakes.release(settled);
        // A third of the way through the settled turn's window.
        await deliveredLater(
          boss,
          new Date(settled.runAt.getTime() - 20_000),
          t.signal,
        );
        const uploading = Date.now();
        await host.plugin(uploadsPlugin).write(uploadScope, {
          data: new TextEncoder().encode('uploaded\n'),
          mediaType: 'image/png',
        });
        const upload = Date.now();
        const uploadStop = await held.sandboxIdleWakes.armed(t, 1);
        await deliveredLater(
          boss,
          new Date(settled.runAt.getTime() + 1_000),
          t.signal,
        );
        // Cancelled, or delivered by now, the stop having run.
        const settledStop = await waitUntil(
          t,
          `the settled turn's stop ${settled.id} to be cancelled or delivered`,
          async () => {
            const state = (
              await boss.findJobs(IDLE_QUEUE, { id: settled.id })
            ).at(0)?.state;
            assert.notEqual(state, 'created');
            assert.notEqual(state, 'active');
            return state;
          },
        );
        const pastSettledStop = {
          settledStop,
          container: await containerStatus(namespace),
        };
        await held.sandboxIdleWakes.release(uploadStop);
        await containerExited(namespace, t);
        const stopped = Date.now();

        const due = uploadStop.runAt.getTime();
        assert.deepStrictEqual(
          {
            pastSettledStop,
            uploadStop: {
              turnId: uploadStop.data.turnId,
              dueAfterUpload:
                due - uploading >= 30_000 && due - upload <= 30_000,
            },
            stoppedAfterUploadWindow: stopped - uploading >= 30_000,
          },
          {
            pastSettledStop: { settledStop: 'cancelled', container: 'running' },
            uploadStop: {
              turnId: settled.data.turnId,
              dueAfterUpload: true,
            },
            stoppedAfterUploadWindow: true,
          },
        );
      } finally {
        await removeNamespace(namespace);
      }
    });

    test(`${name}: a plugin's upload while the chat's turn runs arms no stop of its own, so the one stop due is the turn's, idleTimeoutMs after it ends`, async (t) => {
      const namespace = `busy-${crypto.randomUUID()}`;
      const running: PromiseWithResolvers<void> = Promise.withResolvers();
      const uploaded: PromiseWithResolvers<void> = Promise.withResolvers();
      try {
        await using resources = new AsyncDisposableStack();
        const { storage } = await open(resources);
        const uploadsPlugin = uploads({ directory: UPLOADS });
        const root = defineAgent({
          name: 'root',
          // The turn answers only once the upload it runs during has ended.
          model: new MockLanguageModelV4({
            doStream: async () => {
              running.resolve();
              await uploaded.promise;
              return textResult('done');
            },
          }),
          instructions: [],
          sandbox: defineSandbox(await chatEnvironment(namespace), {
            idleTimeoutMs: 20_000,
          }),
          plugins: [uploadsPlugin],
        });
        const held = new DecoratedIdleWakesStorage(
          storage,
          (wakes) => new HeldWakes(wakes),
        );
        await using host = await new AgentRuntime(root).initialize(
          defineStack(async () => ({ storage: held, clock: globalThis })),
        );
        await host.work();

        const turn = await host.enqueue(
          conversation,
          userTurn('turn-1', 'first'),
        );
        await running.promise;
        const { fileId } = await host.plugin(uploadsPlugin).write(uploadScope, {
          data: new TextEncoder().encode('uploaded\n'),
          mediaType: 'image/png',
        });
        // Read back before the turn answers, so the upload is in the chat's
        // sandbox while the turn still runs.
        const duringTurn = {
          upload: await host.plugin(uploadsPlugin).read(uploadScope, fileId),
          chat: (await host.observe(conversation).conversationStatus()).type,
        };
        const upload = Date.now();
        uploaded.resolve();
        await Array.fromAsync(turn.stream);
        // The turn's stop is armed once it settles; an upload's would have
        // been armed before the upload returned.
        await held.sandboxIdleWakes.armed(t);

        assert.deepStrictEqual(
          {
            duringTurn,
            // The turn's own stop: due idleTimeoutMs after the turn ended,
            // which is after the upload ended.
            stops: held.sandboxIdleWakes.scheduled.map(({ data, runAt }) => ({
              turnId: data.turnId,
              afterTurn: runAt.getTime() - upload > 20_000,
            })),
          },
          {
            duringTurn: {
              upload: {
                data: new TextEncoder().encode('uploaded\n'),
                mediaType: 'image/png',
              },
              chat: 'active',
            },
            stops: [{ turnId: turn.id, afterTurn: true }],
          },
        );
      } finally {
        running.resolve();
        uploaded.resolve();
        await removeNamespace(namespace);
      }
    });

    test(`${name}: a chat whose sandbox declares idleTimeoutMs false keeps its container running after it goes idle, with no stop armed`, async (t) => {
      const namespace = `never-${crypto.randomUUID()}`;
      try {
        await using resources = new AsyncDisposableStack();
        const { storage, boss } = await open(resources);
        const root = defineAgent({
          name: 'root',
          model: bashEachTurn('hostname'),
          instructions: [],
          sandbox: defineSandbox(await chatEnvironment(namespace), {
            idleTimeoutMs: false,
          }),
        });
        await using host = await new AgentRuntime(root).initialize(
          defineStack(async () => ({ storage, clock: globalThis })),
        );
        await host.work();

        await bashOutput(
          await host.enqueue(conversation, userTurn('turn-1', 'first')),
        );

        assert.deepStrictEqual(
          {
            seen: await idleJobStatesDuring(boss, 3_000, t),
            status: await containerStatus(namespace),
          },
          { seen: [], status: 'running' },
        );
      } finally {
        await removeNamespace(namespace);
      }
    });

    test(`${name}: an idle stop whose arming fails once is armed again by its retried settle intent, and the container stops`, async (t) => {
      const namespace = `retried-${crypto.randomUUID()}`;
      try {
        await using resources = new AsyncDisposableStack();
        const { storage } = await open(resources);
        const flaky = new DecoratedIdleWakesStorage(
          storage,
          (wakes) => new FailOnceWakes(wakes),
        );
        const root = defineAgent({
          name: 'root',
          model: bashEachTurn('hostname'),
          instructions: [],
          sandbox: defineSandbox(await chatEnvironment(namespace), {
            idleTimeoutMs: 1_000,
          }),
        });
        await using host = await new AgentRuntime(root).initialize(
          defineStack(async () => ({ storage: flaky, clock: globalThis })),
        );
        await host.work();

        await bashOutput(
          await host.enqueue(conversation, userTurn('turn-1', 'first')),
        );

        await containerExited(namespace, t);
        assert.equal(flaky.sandboxIdleWakes.failedSchedules, 1);
      } finally {
        await removeNamespace(namespace);
      }
    });

    test(`${name}: archiving an idle chat stops its container at once, long before its idleTimeoutMs, and cancels the stop its last turn armed; unarchiving starts nothing, and the next turn runs in that same container, started again with its files`, async (t) => {
      const namespace = `archive-${crypto.randomUUID()}`;
      try {
        await using resources = new AsyncDisposableStack();
        const { storage, boss } = await open(resources);
        const root = defineAgent({
          name: 'root',
          model: bashEachTurn(
            'echo kept > note.txt && hostname',
            'cat note.txt && hostname',
          ),
          instructions: [],
          sandbox: defineSandbox(await chatEnvironment(namespace), {
            idleTimeoutMs: 600_000,
          }),
        });
        const recorded = new DecoratedIdleWakesStorage(
          storage,
          (wakes) => new RecordedWakes(wakes),
        );
        await using host = await new AgentRuntime(root).initialize(
          defineStack(async () => ({ storage: recorded, clock: globalThis })),
        );
        await host.work();

        const first = await bashOutput(
          await host.enqueue(conversation, userTurn('turn-1', 'first')),
        );
        const container = await chatContainer(namespace);
        const idleStop = await recorded.sandboxIdleWakes.armed(t);

        await host.archiveSession(conversation);
        await containerExited(namespace, t);
        // The archive's own stop is deleted once delivered.
        const leftOnQueue = await waitUntil(
          t,
          "only the last turn's cancelled stop on the idle queue",
          async () => {
            const jobs = (await boss.findJobs(IDLE_QUEUE)).map(
              ({ id, state }) => ({ lastTurns: id === idleStop.id, state }),
            );
            assert.deepStrictEqual(jobs, [
              { lastTurns: true, state: 'cancelled' },
            ]);
            return jobs;
          },
        );
        await host.unarchiveSession(conversation);
        const afterUnarchive = await containerStatus(namespace);
        const second = await bashOutput(
          await host.enqueue(conversation, userTurn('turn-2', 'second')),
        );

        const hostname = `${container.id.slice(0, 12)}\n`;
        assert.deepStrictEqual(
          {
            leftOnQueue,
            afterUnarchive,
            turns: [first, second],
            container: (await chatContainer(namespace)).id,
          },
          {
            leftOnQueue: [{ lastTurns: true, state: 'cancelled' }],
            afterUnarchive: 'exited',
            turns: [
              bashSucceeded(hostname),
              bashSucceeded(`kept\n${hostname}`),
            ],
            container: container.id,
          },
        );
      } finally {
        await removeNamespace(namespace);
      }
    });

    test(`${name}: archiving an idle chat while its last turn's settle arms the idle stop leaves that stop cancelled, not armed for idleTimeoutMs`, async (t) => {
      const namespace = `archive-settle-${crypto.randomUUID()}`;
      try {
        await using resources = new AsyncDisposableStack();
        const { storage, boss } = await open(resources);
        const root = defineAgent({
          name: 'root',
          model: bashEachTurn('hostname'),
          instructions: [],
          sandbox: defineSandbox(await chatEnvironment(namespace), {
            idleTimeoutMs: 600_000,
          }),
        });
        const gated = new DecoratedIdleWakesStorage(
          storage,
          (wakes) => new GatedWakes(wakes),
        );
        await using host = await new AgentRuntime(root).initialize(
          defineStack(async () => ({ storage: gated, clock: globalThis })),
        );
        await host.work();

        // The turn's stream is read once the settle is let go: on the
        // embedded storage the settle's admission holds every read.
        const turn = await host.enqueue(
          conversation,
          userTurn('turn-1', 'first'),
        );
        const settleStop = await waitUntil(
          t,
          "the turn's settle to begin arming its stop",
          () => {
            const stop = gated.sandboxIdleWakes.arming.at(0);
            assert.ok(stop, 'no stop is being armed');
            return stop;
          },
        );
        // The archive runs while the settle is held in the middle of arming,
        // and waits for the tree's admission the settle holds.
        let gateOpened = false;
        let whileArming: 'archived' | 'waiting' = 'waiting';
        const archiving = host.archiveSession(conversation).then(() => {
          if (!gateOpened) whileArming = 'archived';
        });
        await deliveredLater(boss, 5, t.signal);
        gateOpened = true;
        gated.sandboxIdleWakes.gate.open();
        assert.equal(
          whileArming,
          'waiting',
          "the archive ended before the settle's stop was armed",
        );
        await archiving;
        await Array.fromAsync(turn.stream);
        await gated.sandboxIdleWakes.armed(t);
        await containerExited(namespace, t);

        const jobs = await boss.findJobs(IDLE_QUEUE, { id: settleStop.id });
        assert.equal(jobs.at(0)?.state, 'cancelled');
      } finally {
        await removeNamespace(namespace);
      }
    });

    test(`${name}: archiving a chat while its turn runs cancels the turn and stops its container, leaving no stop armed`, async (t) => {
      const namespace = `archive-running-${crypto.randomUUID()}`;
      const holding: PromiseWithResolvers<void> = Promise.withResolvers();
      try {
        await using resources = new AsyncDisposableStack();
        const { storage, boss } = await open(resources);
        let calls = 0;
        // The second turn's model call runs until the archive aborts it.
        const model = new MockLanguageModelV4({
          doStream: async ({ prompt, abortSignal }) => {
            if (prompt.at(-1)?.role === 'tool') return textResult('done');
            calls += 1;
            if (calls === 1) {
              return toolCallResult({
                toolCallId: crypto.randomUUID(),
                toolName: 'bash',
                input: JSON.stringify({
                  command: 'hostname',
                  reasoning: 'start',
                }),
              });
            }
            holding.resolve();
            assert.ok(abortSignal, 'the model call carries an abort signal');
            return untilAborted(new Promise<never>(() => {}), abortSignal);
          },
        });
        const root = defineAgent({
          name: 'root',
          model,
          instructions: [],
          sandbox: defineSandbox(await chatEnvironment(namespace), {
            idleTimeoutMs: 600_000,
          }),
        });
        const recorded = new DecoratedIdleWakesStorage(
          storage,
          (wakes) => new RecordedWakes(wakes),
        );
        await using host = await new AgentRuntime(root).initialize(
          defineStack(async () => ({ storage: recorded, clock: globalThis })),
        );
        await host.work();

        await bashOutput(
          await host.enqueue(conversation, userTurn('turn-1', 'first')),
        );
        const firstStop = await recorded.sandboxIdleWakes.armed(t);
        const running = await host.enqueue(
          conversation,
          userTurn('turn-2', 'second'),
        );
        await holding.promise;

        await host.archiveSession(conversation);
        await Array.fromAsync(running.stream);
        await containerExited(namespace, t);
        // The second turn cancelled the first's stop as it started; every
        // other stop is deleted once delivered.
        const leftOnQueue = await waitUntil(
          t,
          "only the first turn's cancelled stop on the idle queue",
          async () => {
            const jobs = (await boss.findJobs(IDLE_QUEUE)).map(
              ({ id, state }) => ({ firstTurns: id === firstStop.id, state }),
            );
            assert.deepStrictEqual(jobs, [
              { firstTurns: true, state: 'cancelled' },
            ]);
            return jobs;
          },
        );

        assert.deepStrictEqual(
          {
            turn: (await host.observe(conversation).status(running.id))?.status,
            leftOnQueue,
          },
          {
            turn: 'cancelled',
            leftOnQueue: [{ firstTurns: true, state: 'cancelled' }],
          },
        );
      } finally {
        await removeNamespace(namespace);
      }
    });

    test(`${name}: a sub-agent of an archived session that collaboration runs again starts its container for that turn and stops it as soon as the turn ends, though its idleTimeoutMs is far off`, async (t) => {
      const rootNamespace = `archive-root-${crypto.randomUUID()}`;
      const childNamespace = `archive-child-${crypto.randomUUID()}`;
      try {
        await using resources = new AsyncDisposableStack();
        const { storage, boss } = await open(resources);
        const rootSteps = [
          toolCallResult({
            toolCallId: 'spawn',
            toolName: 'spawn_agent',
            input: JSON.stringify({
              task_name: 'worker',
              agent_type: 'worker',
              message: 'start',
              fork_turns: 'none',
            }),
          }),
        ];
        const root = defineAgent({
          name: 'root',
          model: new MockLanguageModelV4({
            doStream: async () => rootSteps.shift() ?? textResult('done'),
          }),
          instructions: [],
          sandbox: defineSandbox(await chatEnvironment(rootNamespace), {
            idleTimeoutMs: 600_000,
          }),
          subagents: [
            defineAgent({
              name: 'worker',
              model: bashEachTurn('hostname', 'hostname'),
              instructions: [],
              sandbox: defineSandbox(await chatEnvironment(childNamespace), {
                idleTimeoutMs: 600_000,
              }),
            }),
          ],
        });
        await using host = await new AgentRuntime(root).initialize(
          defineStack(async () => ({ storage, clock: globalThis })),
        );
        await host.work({ concurrency: 2 });

        await Array.fromAsync(
          (await host.enqueue(conversation, userTurn('turn-1', 'delegate')))
            .stream,
        );
        const child = await waitUntil(
          t,
          'the worker to complete with its turns idle',
          async () => {
            const session = (await host.listHistory(conversation.userId)).at(0);
            const worker = session?.children?.at(0);
            assert.ok(worker, 'the session has no worker yet');
            const found = {
              chatId: worker.chatId,
              userId: conversation.userId,
            };
            assert.deepStrictEqual(
              {
                state: worker.state,
                turns: await storage.queue.getTurnActivity(found),
              },
              { state: 'completed', turns: 'idle' },
            );
            return found;
          },
        );
        const childStatus = async () =>
          (await (await chatContainer(childNamespace, child.chatId)).inspect())
            .State;

        await host.archiveSession(conversation);
        // The archive's stops are delivered and deleted; the cancelled ones,
        // its turns' idle stops, stay.
        await containerExited(childNamespace, t, child.chatId);
        // No engine event says that a job row left the created state.
        await armedStopsGone(boss, t);
        const stoppedByArchive = await childStatus();
        const childEvents = await dieEvents(childNamespace, child.chatId, t);
        try {
          await host.deliver(
            createInterAgentCommunication({
              author: conversation,
              recipient: child,
              content: 'run again',
            }),
            MessageDeliveryModes.TriggerTurn,
          );
          // The stream opens after the archive's stop, so its first die is
          // the stop that follows the turn's start.
          await nextDie(
            childEvents,
            t,
            "the child's container to stop again after the delivered turn",
          );
        } finally {
          childEvents.destroy();
        }
        const ranAgain = await childStatus();
        assert.notEqual(ranAgain?.StartedAt, stoppedByArchive?.StartedAt);
        assert.equal(ranAgain?.Status, 'exited');

        assert.deepStrictEqual(
          {
            leftArmed: (await idleJobStates(boss)).includes('created'),
            archived: (
              await host.listHistory(conversation.userId, { archived: true })
            ).map(({ chatId }) => chatId),
          },
          { leftArmed: false, archived: [conversation.chatId] },
        );
      } finally {
        await removeNamespace(rootNamespace);
        await removeNamespace(childNamespace);
      }
    });

    test(`${name}: archiving a chat whose sandbox declares idleTimeoutMs false stops its container too, and a stop that fails is delivered again until the container has exited, the session archived throughout`, async (t) => {
      const namespace = `archive-retry-${crypto.randomUUID()}`;
      try {
        await using resources = new AsyncDisposableStack();
        const { storage, boss } = await open(resources);
        const environment = new FailOnceStopEnvironment(
          await chatEnvironment(namespace),
        );
        const root = defineAgent({
          name: 'root',
          model: bashEachTurn('hostname'),
          instructions: [],
          sandbox: defineSandbox(environment, { idleTimeoutMs: false }),
        });
        await using host = await new AgentRuntime(root).initialize(
          defineStack(async () => ({ storage, clock: globalThis })),
        );
        await host.work();

        await bashOutput(
          await host.enqueue(conversation, userTurn('turn-1', 'first')),
        );
        await host.archiveSession(conversation);
        await containerExited(namespace, t);
        await waitUntil(t, 'an empty idle queue', async () =>
          assert.deepStrictEqual(await idleJobStates(boss), []),
        );

        assert.deepStrictEqual(
          {
            failedStops: environment.failedStops,
            archived: (
              await host.listHistory(conversation.userId, { archived: true })
            ).map(({ chatId }) => chatId),
          },
          { failedStops: 1, archived: [conversation.chatId] },
        );
      } finally {
        await removeNamespace(namespace);
      }
    });
  }),
);

test("postgres: a chat's idle stop, delivered by a worker that never ran its turn, stops its container, and the next turn on the worker that ran the first runs in that same container, started again", async (t) => {
  const namespace = `workers-${crypto.randomUUID()}`;
  try {
    await using resources = new AsyncDisposableStack();
    const database = resources.use(await testPostgres.database());
    // Two worker processes on one database, each with its own pool, pg-boss,
    // environment and held sandboxes.
    const workerHost = async (model: MockLanguageModelV4) => {
      const { storage, boss } = await postgresStorage(resources, database);
      const root = defineAgent({
        name: 'root',
        model,
        instructions: [],
        sandbox: defineSandbox(await chatEnvironment(namespace), {
          idleTimeoutMs: 10_000,
        }),
      });
      const held = new DecoratedIdleWakesStorage(
        storage,
        (wakes) => new HeldWakes(wakes),
      );
      const host = resources.use(
        await new AgentRuntime(root).initialize(
          defineStack(async () => ({ storage: held, clock: globalThis })),
        ),
      );
      return { host, boss, wakes: held.sandboxIdleWakes };
    };
    const a = await workerHost(bashEachTurn('hostname', 'hostname'));
    const b = await workerHost(bashEachTurn());

    const aWorking = await a.host.work();
    const first = await bashOutput(
      await a.host.enqueue(conversation, userTurn('turn-1', 'first')),
    );
    const container = await chatContainer(namespace);
    const stop = await a.wakes.armed(t);
    await aWorking[Symbol.asyncDispose]();
    // In the queue only once the turn's worker has stopped working.
    await a.wakes.release(stop);
    await deliveredLater(
      a.boss,
      new Date(stop.runAt.getTime() + 1_000),
      t.signal,
    );
    const dueWithNoWorker = {
      container: await containerStatus(namespace),
      stop: (await a.boss.findJobs(IDLE_QUEUE, { id: stop.id })).map(
        ({ state }) => state,
      ),
    };
    const bWorking = await b.host.work();
    await b.wakes.delivered(t, stop);
    const stoppedByB = (await namespaceContainers(namespace)).map(
      ({ Id, State }) => ({ Id, State }),
    );
    await bWorking[Symbol.asyncDispose]();
    await a.host.work();
    const second = await bashOutput(
      await a.host.enqueue(conversation, userTurn('turn-2', 'second')),
    );

    const hostname = `${container.id.slice(0, 12)}\n`;
    assert.deepStrictEqual(
      {
        first,
        dueWithNoWorker,
        stoppedByB,
        second,
        container: (await chatContainer(namespace)).id,
      },
      {
        first: bashSucceeded(hostname),
        dueWithNoWorker: { container: 'running', stop: ['created'] },
        stoppedByB: [{ Id: container.id, State: 'exited' }],
        second: bashSucceeded(hostname),
        container: container.id,
      },
    );
  } finally {
    await removeNamespace(namespace);
  }
});

test("postgres: a child agent whose turn ends while its parent waits in wait_agent stops its own container after its idleTimeoutMs, while the parent's keeps running through the parent's turn, which stops its own once it has been idle that long", async (t) => {
  const rootNamespace = `parent-${crypto.randomUUID()}`;
  const childNamespace = `child-${crypto.randomUUID()}`;
  const answer: PromiseWithResolvers<void> = Promise.withResolvers();
  try {
    await using resources = new AsyncDisposableStack();
    const { storage, boss } = await postgresStorage(
      resources,
      resources.use(await testPostgres.database()),
    );
    let rootCalls = 0;
    let waitedPrompt: string | undefined;
    // Spawns the child and waits for it, then answers only once the test
    // has looked at both containers.
    const rootModel = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        rootCalls += 1;
        if (rootCalls === 1) {
          return toolCallResult({
            toolCallId: 'spawn',
            toolName: 'spawn_agent',
            input: JSON.stringify({
              task_name: 'research',
              agent_type: 'worker',
              message: 'Find the answer',
              fork_turns: 'none',
            }),
          });
        }
        if (rootCalls === 2) {
          return toolCallResult({
            toolCallId: 'wait',
            toolName: 'wait_agent',
            input: JSON.stringify({ timeout_ms: 60_000 }),
          });
        }
        waitedPrompt ??= JSON.stringify(prompt);
        await answer.promise;
        return textResult('root done');
      },
    });
    const root = defineAgent({
      name: 'root',
      model: rootModel,
      instructions: [],
      sandbox: defineSandbox(await chatEnvironment(rootNamespace), {
        idleTimeoutMs: 3_000,
      }),
      subagents: [
        defineAgent({
          name: 'worker',
          model: bashEachTurn('hostname'),
          instructions: [],
          sandbox: defineSandbox(await chatEnvironment(childNamespace), {
            idleTimeoutMs: 3_000,
          }),
        }),
      ],
    });
    const recorded = new DecoratedIdleWakesStorage(
      storage,
      (wakes) => new RecordedWakes(wakes),
    );
    await using host = await new AgentRuntime(root).initialize(
      defineStack(async () => ({ storage: recorded, clock: globalThis })),
    );
    await host.work({ concurrency: 2 });

    const turn = await host.enqueue(
      conversation,
      userTurn('turn-1', 'Research it'),
    );
    // The child's: the parent's turn has not settled, so arms none.
    const childStop = await recorded.sandboxIdleWakes.armed(t);
    await waitUntil(t, "the child's stop to be delivered", async () =>
      assert.deepStrictEqual(await idleJobStates(boss), []),
    );
    const soleStatus = async (namespace: string) =>
      (await namespaceContainers(namespace)).map(({ State }) => State);
    const childStopped = {
      child: await soleStatus(childNamespace),
      parent: await soleStatus(rootNamespace),
      parentChat: (await host.observe(conversation).conversationStatus()).type,
      waitedForChild: waitedPrompt?.includes('"timed_out":false'),
    };
    const childDue = await dueAfterFinish(
      storage,
      childStop.data,
      childStop.runAt,
    );
    answer.resolve();
    await Array.fromAsync(turn.stream);
    const parentStop = await recorded.sandboxIdleWakes.armed(t, 1);
    const parentDue = await dueAfterFinish(
      storage,
      parentStop.data,
      parentStop.runAt,
    );
    await containerExited(rootNamespace, t);
    assert.deepStrictEqual(await soleStatus(rootNamespace), ['exited']);

    assert.deepStrictEqual(
      {
        childStop: childStop.data.conversation.chatId !== conversation.chatId,
        parentStop: parentStop.data.conversation.chatId,
        childDueAfterFinish: childDue,
        childStopped,
        parentDueAfterFinish: parentDue,
      },
      {
        childStop: true,
        childDueAfterFinish: 3_000,
        childStopped: {
          child: ['exited'],
          parent: ['running'],
          parentChat: 'active',
          waitedForChild: true,
        },
        parentStop: conversation.chatId,
        parentDueAfterFinish: 3_000,
      },
    );
  } finally {
    answer.resolve();
    await removeNamespace(rootNamespace);
    await removeNamespace(childNamespace);
  }
});
