import { untilAborted } from '@zukhruf/async';
import { PostgresDatabase as ZukhrufPostgresDatabase } from '@zukhruf/database/postgres';
import { TemporaryFiles } from '@zukhruf/fs';
import { describe, test } from '@zukhruf/parameterized-test';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { DockerTestbed } from '@zukhruf/testing/docker';
import { Postgres, type PostgresDatabase } from '@zukhruf/testing/postgres';
import { MockLanguageModelV4 } from 'ai/test';
import { Hono } from 'hono';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { type Db, PgBoss } from 'pg-boss';
import { z } from 'zod';

import {
  type AgentDeclaration,
  type AgentHost,
  AgentRuntime,
  type AgentStack,
  type AgentStorage,
  EmbeddedAgentStorage,
  PgBossConversationStatusChangeSource,
  PgBossWakeScheduler,
  PostgresAgentStorage,
  defineAgent,
  defineSandbox,
  defineStack,
} from '@deepagents/agent';
import {
  type SchedulingWake,
  conversationScheduling,
  conversationSchedulingCapabilities,
} from '@deepagents/agent/conversation-scheduling';
import {
  type HttpEnv,
  type HttpProjection,
  http,
} from '@deepagents/agent/http';
import {
  type ScheduleTarget,
  type ScheduledTaskTransaction,
  ScheduledTasks,
  schedules,
  schedulesCapabilities,
} from '@deepagents/agent/schedules';
import { uploads } from '@deepagents/agent/uploads';
import {
  UPLOAD_FILENAME_HEADER,
  uploadsHttp,
} from '@deepagents/agent/uploads/http';
import { type SandboxEnvironment } from '@deepagents/sandbox';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';
import { VirtualSandboxEnvironment } from '@deepagents/sandbox/virtual';
import {
  MessageDeliveryModes,
  createInterAgentCommunication,
} from '@deepagents/team';

import { bossDatabase } from '../../testing/boss-database.fixture.ts';
import { ownerEvents } from '../../testing/owner-events.fixture.ts';
import {
  textResult,
  toolCallResult,
} from '../../testing/stream-results.fixture.ts';

/** The storage on the pool of `options`, with its tables in `public`; the runtime initializes it. */
function openPostgresStorage(
  options: Omit<
    Extract<
      ConstructorParameters<typeof PostgresAgentStorage>[0],
      { pool: unknown }
    >,
    'database'
  >,
) {
  return new PostgresAgentStorage({
    ...options,
    database: new ZukhrufPostgresDatabase(
      new NodePostgresQueryable(options.pool),
      { schema: 'public' },
    ),
  });
}

const MOUNT = '/zukhruf/v1';

const testbed = new DockerTestbed({ environment: process.env });
const defaults = await testbed.defaults();
const testPostgres = new Postgres({ environment: process.env });

const acceptedBodySchema = z.looseObject({ turnId: z.string() });
const historySchema = z.array(
  z.looseObject({
    chatId: z.string(),
    status: z.looseObject({ type: z.string() }),
    children: z.array(
      z.looseObject({
        chatId: z.string(),
        path: z.string(),
        state: z.string(),
      }),
    ),
  }),
);

/** One host process's storage on the database, with its own pool and pg-boss. */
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
  const pool = database.pool();
  const storage = resources.use(
    openPostgresStorage({
      pool,
      boss,
      queue: { pollingIntervalSeconds: 0.5 },
    }),
  );
  const transaction: ScheduledTaskTransaction = async (operation) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const db: Db = {
        executeSql: (text, values) => client.query(text, values),
      };
      const result = await operation(db);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  };
  return { storage, boss, transaction };
}

const storages = [
  {
    name: 'embedded',
    open: async (resources: AsyncDisposableStack) => {
      const directory = resources.use(
        await new TemporaryFiles().directory('zukhruf-'),
      );
      const storage = resources.use(
        new EmbeddedAgentStorage({ directory: directory.path }),
      );
      // A test uses the storage's pg-boss before a runtime starts the storage.
      await storage.initialize();
      const transaction: ScheduledTaskTransaction = (operation) =>
        storage.queueDatabase.transaction((tx) => operation(bossDatabase(tx)));
      return { storage, boss: storage.boss, transaction };
    },
  },
  {
    name: 'postgres',
    open: async (resources: AsyncDisposableStack) =>
      postgresStorage(resources, resources.use(await testPostgres.database())),
  },
] satisfies {
  name: string;
  open(resources: AsyncDisposableStack): Promise<{
    storage: AgentStorage;
    boss: PgBoss;
    transaction: ScheduledTaskTransaction;
  }>;
}[];

/** A runtime of the root agent `name` on the stack's parts, served as http(runtime, ...projections) behind a user header. */
async function serveAgent(
  resources: AsyncDisposableStack,
  stack: Awaited<ReturnType<AgentStack>>,
  agent: Pick<
    AgentDeclaration,
    'name' | 'model' | 'sandbox' | 'subagents' | 'plugins' | 'toolApproval'
  >,
  ...projections: HttpProjection[]
) {
  const runtime = resources.use(
    await new AgentRuntime(
      defineAgent({ instructions: [], ...agent }),
    ).initialize(defineStack(async () => stack)),
  );
  const app = new Hono<HttpEnv>();
  app.use(`${MOUNT}/*`, (context, next) => {
    context.set('userId', context.req.header('x-user-id') ?? 'user-1');
    return next();
  });
  app.route(MOUNT, http(runtime, ...projections));
  return { app, runtime };
}

function postTurn(app: Hono<HttpEnv>, sessionId: string) {
  return app.request(`${MOUNT}/session/${sessionId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      message: {
        id: `message-${randomUUID()}`,
        role: 'user',
        parts: [{ type: 'text', text: 'Hello' }],
      },
      trigger: 'submit-message',
    }),
  });
}

async function startTurn(app: Hono<HttpEnv>, sessionId: string) {
  const response = await postTurn(app, sessionId);
  assert.equal(response.status, 202);
  return acceptedBodySchema.parse(await response.json()).turnId;
}

/** Starts the session with a turn, once that turn has completed. */
async function completedTurn(
  { app, runtime }: { app: Hono<HttpEnv>; runtime: AgentHost },
  sessionId: string,
  signal: AbortSignal,
) {
  const turnId = await startTurn(app, sessionId);
  await waitFor(
    async () =>
      assert.equal(
        (
          await runtime
            .observe({ chatId: sessionId, userId: 'user-1' })
            .status(turnId)
        )?.status,
        'completed',
      ),
    { signal },
  );
}

function deleteSession(
  app: Hono<HttpEnv>,
  sessionId: string,
  userId = 'user-1',
) {
  return app.request(`${MOUNT}/session/${sessionId}`, {
    method: 'DELETE',
    headers: { 'x-user-id': userId },
  });
}

async function answer(response: Response) {
  const text = await response.text();
  const body: unknown = text === '' ? null : JSON.parse(text);
  return {
    status: response.status,
    cacheControl: response.headers.get('cache-control'),
    body,
  };
}

function sessionNotFound(sessionId: string) {
  return {
    status: 404,
    cacheControl: 'no-store',
    body: {
      error: 'Session not found',
      cause: {
        code: 'zukhruf/session-not-found',
        detail: `Session ${sessionId} does not exist`,
      },
    },
  };
}

const deleted = { status: 204, cacheControl: 'no-store', body: null };

/** The containers of the namespace, or of one chat in it, found by their labels. */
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

/** Removes every container of the test's namespace, by its label. */
async function removeNamespace(namespace: string): Promise<void> {
  const client = await testbed.client();
  for (const { Id } of await namespaceContainers(namespace)) {
    await (await client.containers.find(Id))?.remove({ force: true });
  }
}

/** The file the root's turn wrote, read through a handle of its own that opens the chat's sandbox. */
async function readKept(
  environment: SandboxEnvironment,
  chat: { chatId: string; userId: string },
) {
  await using sandbox = await environment.open(chat);
  const read = await sandbox.run({ command: 'cat /tmp/kept.txt' });
  return read.exitCode === 0 ? read.stdout : 'gone';
}

/** The root's tool call that spawns the worker sub-agent at /root/worker. */
function spawnWorker() {
  return toolCallResult({
    toolCallId: randomUUID(),
    toolName: 'spawn_agent',
    input: JSON.stringify({
      task_name: 'worker',
      agent_type: 'worker',
      message: 'start',
      fork_turns: 'none',
    }),
  });
}

function worker(sandbox: AgentDeclaration['sandbox']) {
  return defineAgent({
    name: 'worker',
    instructions: [],
    sandbox,
    model: new MockLanguageModelV4({
      doStream: async () => textResult('worker done'),
    }),
  });
}

/** The worker's conversation, once the session and its worker are idle with nothing queued. */
function idleChild(
  app: Hono<HttpEnv>,
  storage: AgentStorage,
  sessionId: string,
  signal: AbortSignal,
) {
  const root = { chatId: sessionId, userId: 'user-1' };
  return waitFor(
    async () => {
      const history = historySchema.parse(
        await (await app.request(`${MOUNT}/history`)).json(),
      );
      const session = history.find(({ chatId }) => chatId === sessionId);
      const found = session?.children.find(
        ({ path }) => path === '/root/worker',
      );
      assert.deepStrictEqual(
        { session: session?.status.type, worker: found?.state },
        { session: 'idle', worker: 'completed' },
      );
      assert.ok(found);
      const child = { chatId: found.chatId, userId: 'user-1' };
      for (const member of [root, child]) {
        assert.equal(await storage.queue.getTurnActivity(member), 'idle');
      }
      return child;
    },
    { signal },
  );
}

/** How long a DELETE waits for a running turn: Codex's wait_for_thread_shutdown bound. */
const SHUTDOWN_TIMEOUT_MS = 10_000;
/** What a DELETE that waited the whole bound may take beyond it on a loaded test host. */
const SHUTDOWN_MARGIN_MS = 10_000;

/** Waits until the turn's stream reads running. */
/**
 * Virtual chat sandboxes whose skill discovery, the directory listing a
 * chat's first turn makes before its stream runs, holds the turn and ignores
 * its abort, then fails it: when `fail()` is called, or once `until` resolves.
 */
function stallingDiscovery(until?: () => Promise<void>) {
  const virtual = new VirtualSandboxEnvironment();
  const entered: PromiseWithResolvers<void> = Promise.withResolvers();
  const failed: PromiseWithResolvers<void> = Promise.withResolvers();
  const environment: SandboxEnvironment = {
    open: async (chat) => {
      const sandbox = await virtual.open(chat);
      return new Proxy(sandbox, {
        get: (target, property): unknown => {
          if (property === 'listDirectory') {
            return async () => {
              entered.resolve();
              await (until?.() ?? failed.promise);
              throw new Error('the sandbox failed the turn');
            };
          }
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
    resume: (chat) => virtual.resume(chat),
    delete: (chat) => virtual.delete(chat),
  };
  return {
    environment,
    entered: entered.promise,
    fail: () => failed.resolve(),
  };
}

/**
 * The states of the session's dead-lettered turns, once none is in the turn
 * queue and each has settled as an orphan. With `orphanOptional`, a turn may
 * also have ended without dead-lettering, or its dead-letter job been removed.
 */
function settledOrphans(
  boss: PgBoss,
  sessionId: string,
  signal: AbortSignal,
  { orphanOptional = false } = {},
) {
  // A dead-letter job completes only after its orphan is settled.
  return waitFor(
    async () => {
      const turns = await boss.findJobs('zukhruf-turns', { key: sessionId });
      const orphans = (
        await boss.findJobs<{ chatId: string }>('zukhruf-turns-dead')
      )
        .filter(({ data }) => data.chatId === sessionId)
        .map(({ state }) => state);
      assert.deepStrictEqual(
        { turns: turns.length, orphans },
        {
          turns: 0,
          orphans: orphanOptional && orphans.length === 0 ? [] : ['completed'],
        },
      );
      return orphans;
    },
    { signal },
  );
}

/**
 * Conversation-scheduling wakes on pg-boss whose first cancel fails, as when
 * pg-boss is briefly unreachable: a replaced dynamic wake stays armed while
 * the chat's metadata no longer names it.
 */
class FirstCancelFails extends PgBossWakeScheduler<SchedulingWake> {
  #cancels = 0;

  override async cancel(id: string): Promise<void> {
    this.#cancels += 1;
    if (this.#cancels === 1) throw new Error('pg-boss is unreachable');
    await super.cancel(id);
  }
}

/** The states of the jobs in the wake queue, sorted. */
async function wakeStates(boss: PgBoss, queue: string) {
  return (await boss.findJobs(queue)).map(({ state }) => state).toSorted();
}

void describe.each(storages, ({ name, open }) =>
  describe(name, () => {
    test(`${name}: DELETE /session/:sessionId answers 404 for an unknown session, another user's session, another runtime's root and a deleted session, and leaves the session to its owner until its owner deletes it`, async (t) => {
      await using resources = new AsyncDisposableStack();
      const { storage } = await open(resources);
      const sandbox = defineSandbox(new VirtualSandboxEnvironment());
      const model = () =>
        new MockLanguageModelV4({ doStream: async () => textResult('done') });
      const owner = await serveAgent(
        resources,
        { storage, clock: globalThis },
        {
          name: 'owner',
          model: model(),
          sandbox,
        },
      );
      const other = await serveAgent(
        resources,
        { storage, clock: globalThis },
        {
          name: 'other',
          model: model(),
          sandbox,
        },
      );
      resources.use(await owner.runtime.work());
      const sessionId = randomUUID();
      const unknownId = randomUUID();
      await completedTurn(owner, sessionId, t.signal);
      const ownerSession = async () =>
        (await owner.app.request(`${MOUNT}/session/${sessionId}`)).status;

      const unknown = await answer(await deleteSession(owner.app, unknownId));
      const otherUser = await answer(
        await deleteSession(owner.app, sessionId, 'user-2'),
      );
      const otherRuntime = await answer(
        await deleteSession(other.app, sessionId),
      );
      const keptForOwner = await ownerSession();
      const first = await answer(await deleteSession(owner.app, sessionId));
      const second = await answer(await deleteSession(owner.app, sessionId));

      assert.deepStrictEqual(
        { unknown, otherUser, otherRuntime, keptForOwner, first, second },
        {
          unknown: sessionNotFound(unknownId),
          otherUser: sessionNotFound(sessionId),
          otherRuntime: sessionNotFound(sessionId),
          keptForOwner: 200,
          first: deleted,
          second: sessionNotFound(sessionId),
        },
      );
    });

    test(`${name}: GET /events tells the owner that DELETE /session/:sessionId deleted the session and its sub-agent's chat, with one lifecycle 'deleted' change for each`, async (t) => {
      await using resources = new AsyncDisposableStack();
      const { storage } = await open(resources);
      const sandbox = defineSandbox(new VirtualSandboxEnvironment());
      const rootSteps = [spawnWorker()];
      const { app, runtime } = await serveAgent(
        resources,
        { storage, clock: globalThis },
        {
          name: 'root',
          model: new MockLanguageModelV4({
            doStream: async () => rootSteps.shift() ?? textResult('done'),
          }),
          sandbox,
          subagents: [worker(sandbox)],
        },
      );
      resources.use(await runtime.work({ concurrency: 2 }));
      const sessionId = randomUUID();
      await startTurn(app, sessionId);
      const child = await idleChild(app, storage, sessionId, t.signal);
      // The stream ends when the test's limit aborts it.
      const subscription = await app.request(`${MOUNT}/events`, {
        signal: t.signal,
      });
      const events = ownerEvents(subscription);
      const first = await events.next();

      const response = await answer(await deleteSession(app, sessionId));
      const lifecycle: Record<string, unknown>[] = [];
      for await (const event of events) {
        if (event.lifecycle === undefined) continue;
        lifecycle.push(event);
        if (lifecycle.length === 2) break;
      }

      const change = (id: string) => ({
        type: 'change',
        resource: 'conversation',
        id,
        lifecycle: 'deleted',
      });
      assert.deepStrictEqual(
        {
          first: first.value,
          response,
          lifecycle: lifecycle.toSorted((left, right) =>
            String(left.id).localeCompare(String(right.id)),
          ),
        },
        {
          first: { type: 'ready' },
          response: deleted,
          lifecycle: [change(sessionId), change(child.chatId)].toSorted(
            (left, right) => left.id.localeCompare(right.id),
          ),
        },
      );
    });

    test(`${name}: DELETE /session/:sessionId of a session whose turn spawned a sub-agent, with mail and a turn queued for the sub-agent, removes the root and the sub-agent: their chats, streams, mail, queued turns and containers`, async (t) => {
      const namespace = `delete-${randomUUID()}`;
      try {
        await using resources = new AsyncDisposableStack();
        const { storage } = await open(resources);
        const environment = new DockerSandboxEnvironment({
          namespace,
          container: defaults,
        });
        const sandbox = defineSandbox(environment, { idleTimeoutMs: false });
        const rootSteps = [
          toolCallResult({
            toolCallId: randomUUID(),
            toolName: 'bash',
            input: JSON.stringify({
              command: 'echo kept > /tmp/kept.txt',
              reasoning: 'leave a file in the chat sandbox',
            }),
          }),
          spawnWorker(),
        ];
        const { app, runtime } = await serveAgent(
          resources,
          { storage, clock: globalThis },
          {
            name: 'root',
            model: new MockLanguageModelV4({
              doStream: async () => rootSteps.shift() ?? textResult('done'),
            }),
            sandbox,
            subagents: [worker(sandbox)],
          },
        );
        const workers = await runtime.work({ concurrency: 2 });
        const sessionId = randomUUID();
        const root = { chatId: sessionId, userId: 'user-1' };
        const turnId = await startTurn(app, sessionId);
        const child = await idleChild(app, storage, sessionId, t.signal);
        // With no worker left, the mail's turn stays queued.
        await workers[Symbol.asyncDispose]();
        await runtime.deliver(
          createInterAgentCommunication({
            author: root,
            recipient: child,
            content: 'run again',
          }),
          MessageDeliveryModes.TriggerTurn,
        );
        const streamIds = await storage.streams.store.listStreamIds();
        const fileBefore = await readKept(environment, root);
        const before = {
          file: fileBefore,
          rootTurn: streamIds.includes(turnId),
          // A turn id names its conversation's namespace second.
          conversationsWithStreams: new Set(
            streamIds.map((id) => id.split(':')[1]),
          ).size,
          childMail: await storage.mailboxStore.hasPending(child),
          childActivity: await storage.queue.getTurnActivity(child),
          containers: (await namespaceContainers(namespace)).length,
        };

        const response = await answer(await deleteSession(app, sessionId));

        const containers = (await namespaceContainers(namespace)).length;
        const history = historySchema.parse(
          await (await app.request(`${MOUNT}/history`)).json(),
        );
        assert.deepStrictEqual(
          {
            before,
            response,
            session: await answer(
              await app.request(`${MOUNT}/session/${sessionId}`),
            ),
            history: history.map(({ chatId }) => chatId),
            chats: {
              root: await storage.store.getChat(root.chatId),
              child: await storage.store.getChat(child.chatId),
            },
            streams: await Promise.all(
              streamIds.map((id) => storage.streams.store.getStream(id)),
            ),
            childMail: await storage.mailboxStore.hasPending(child),
            activity: {
              root: await storage.queue.getTurnActivity(root),
              child: await storage.queue.getTurnActivity(child),
            },
            containers,
            fileAfterReopen: await readKept(environment, root),
          },
          {
            before: {
              file: 'kept\n',
              rootTurn: true,
              conversationsWithStreams: 2,
              childMail: true,
              childActivity: 'queued',
              containers: 2,
            },
            response: deleted,
            session: sessionNotFound(sessionId),
            history: [],
            chats: { root: undefined, child: undefined },
            streams: streamIds.map(() => undefined),
            childMail: false,
            activity: { root: 'idle', child: 'idle' },
            containers: 0,
            fileAfterReopen: 'gone',
          },
        );
      } finally {
        await removeNamespace(namespace);
      }
    });

    test(`${name}: a DELETE cut short by a failing sandbox delete leaves the session absent and admitting nothing, and a second DELETE finishes it`, async (t) => {
      await using resources = new AsyncDisposableStack();
      const { storage } = await open(resources);
      const virtual = new VirtualSandboxEnvironment();
      const deletes: string[] = [];
      let backendDown = true;
      const environment: SandboxEnvironment = {
        open: (chat) => virtual.open(chat),
        resume: (chat) => virtual.resume(chat),
        delete: async (chat) => {
          deletes.push(chat.chatId);
          if (backendDown) {
            backendDown = false;
            throw new Error('the sandbox backend is down');
          }
          await virtual.delete(chat);
        },
      };
      const sandbox = defineSandbox(environment);
      const rootSteps = [spawnWorker()];
      const { app, runtime } = await serveAgent(
        resources,
        { storage, clock: globalThis },
        {
          name: 'root',
          model: new MockLanguageModelV4({
            doStream: async () => rootSteps.shift() ?? textResult('done'),
          }),
          sandbox,
          subagents: [worker(sandbox)],
        },
      );
      resources.use(await runtime.work({ concurrency: 2 }));
      const sessionId = randomUUID();
      const root = { chatId: sessionId, userId: 'user-1' };
      await startTurn(app, sessionId);
      const child = await idleChild(app, storage, sessionId, t.signal);
      const refusal = async (operation: Promise<unknown>) =>
        operation.then(
          () => 'admitted',
          (error: unknown) => (Error.isError(error) ? error.name : 'rejected'),
        );

      const cutShort = (await deleteSession(app, sessionId)).status;
      const meanwhile = {
        session: await answer(
          await app.request(`${MOUNT}/session/${sessionId}`),
        ),
        history: historySchema
          .parse(await (await app.request(`${MOUNT}/history`)).json())
          .map(({ chatId }) => chatId),
        createSession: await refusal(runtime.createSession(root)),
        rootTurn: await refusal(
          runtime.enqueue(root, {
            message: {
              id: randomUUID(),
              role: 'user',
              parts: [{ type: 'text', text: 'again' }],
            },
            trigger: 'submit-message',
          }),
        ),
        childMail: await refusal(
          runtime.deliver(
            createInterAgentCommunication({
              author: root,
              recipient: child,
              content: 'run again',
            }),
            MessageDeliveryModes.TriggerTurn,
          ),
        ),
        rowsKept: {
          root: (await storage.store.getChat(root.chatId)) !== undefined,
          child: (await storage.store.getChat(child.chatId)) !== undefined,
        },
      };
      const retried = await answer(await deleteSession(app, sessionId));

      assert.deepStrictEqual(
        {
          cutShort,
          meanwhile,
          retried,
          deletes,
          chats: {
            root: await storage.store.getChat(root.chatId),
            child: await storage.store.getChat(child.chatId),
          },
        },
        {
          cutShort: 500,
          meanwhile: {
            session: sessionNotFound(sessionId),
            history: [],
            createSession: 'ConversationNotFoundError',
            rootTurn: 'ConversationNotFoundError',
            childMail: 'ConversationNotFoundError',
            rowsKept: { root: true, child: true },
          },
          retried: deleted,
          deletes: [child.chatId, child.chatId, root.chatId],
          chats: { root: undefined, child: undefined },
        },
      );
    });

    test(`${name}: a DELETE whose host data cleanup rejects answers 500 and keeps every chat row, and its retry calls the cleanup again with the same conversations and deletes the session; each cleanup call comes once every container of the session is gone`, async (t) => {
      const namespace = `cleanup-${randomUUID()}`;
      try {
        await using resources = new AsyncDisposableStack();
        const { storage } = await open(resources);
        const sandbox = defineSandbox(
          new DockerSandboxEnvironment({ namespace, container: defaults }),
          { idleTimeoutMs: false },
        );
        const cleanups: { conversations: string[]; containers: number }[] = [];
        const rootSteps = [spawnWorker()];
        const runtime = resources.use(
          await new AgentRuntime(
            defineAgent({
              name: 'root',
              instructions: [],
              model: new MockLanguageModelV4({
                doStream: async () => rootSteps.shift() ?? textResult('done'),
              }),
              sandbox,
              subagents: [worker(sandbox)],
            }),
          ).initialize(
            defineStack(async () => ({
              storage,
              clock: globalThis,
              conversationDataCleanup: async (conversations) => {
                cleanups.push({
                  conversations: conversations
                    .map(({ userId, chatId }) => `${userId}/${chatId}`)
                    .toSorted(),
                  containers: (await namespaceContainers(namespace)).length,
                });
                if (cleanups.length === 1) {
                  throw new Error('the volume service is down');
                }
              },
            })),
          ),
        );
        const app = new Hono<HttpEnv>();
        app.use(`${MOUNT}/*`, (context, next) => {
          context.set('userId', 'user-1');
          return next();
        });
        app.route(MOUNT, http(runtime));
        resources.use(await runtime.work({ concurrency: 2 }));
        const sessionId = randomUUID();
        await startTurn(app, sessionId);
        const child = await idleChild(app, storage, sessionId, t.signal);
        const members = [
          `user-1/${sessionId}`,
          `user-1/${child.chatId}`,
        ].toSorted();
        const containersBefore = (await namespaceContainers(namespace)).length;

        const cutShort = (await deleteSession(app, sessionId)).status;
        const meanwhile = {
          session: await answer(
            await app.request(`${MOUNT}/session/${sessionId}`),
          ),
          rowsKept: {
            root: (await storage.store.getChat(sessionId)) !== undefined,
            child: (await storage.store.getChat(child.chatId)) !== undefined,
          },
        };
        const retried = await answer(await deleteSession(app, sessionId));

        assert.deepStrictEqual(
          {
            containersBefore,
            cutShort,
            meanwhile,
            retried,
            session: await answer(
              await app.request(`${MOUNT}/session/${sessionId}`),
            ),
            cleanups,
            chats: {
              root: await storage.store.getChat(sessionId),
              child: await storage.store.getChat(child.chatId),
            },
          },
          {
            containersBefore: 2,
            cutShort: 500,
            meanwhile: {
              session: sessionNotFound(sessionId),
              rowsKept: { root: true, child: true },
            },
            retried: deleted,
            session: sessionNotFound(sessionId),
            cleanups: [
              { conversations: members, containers: 0 },
              { conversations: members, containers: 0 },
            ],
            chats: { root: undefined, child: undefined },
          },
        );
      } finally {
        await removeNamespace(namespace);
      }
    });

    test(`${name}: DELETE /session/:sessionId archives the schedules task that targets the session and keeps the one that does not, cancels the cron and dynamic wakes the agent armed through conversation-scheduling, and a wake of the session left armed comes due after the delete and finishes without a retry`, async (t) => {
      await using resources = new AsyncDisposableStack();
      const { storage, boss, transaction } = await open(resources);
      await ScheduledTasks.install({ boss, transaction });
      const scheduled = schedules({
        queue: `scheduled-${randomUUID()}`,
        reconciliationIntervalMs: 50,
      });
      const wakeQueue = `scheduling-${randomUUID()}`;
      const wakes = new FirstCancelFails(boss, {
        queue: wakeQueue,
        pollingIntervalSeconds: 0.5,
      });
      await wakes.initialize();
      const wakeup = () =>
        toolCallResult({
          toolCallId: randomUUID(),
          toolName: 'ScheduleWakeup',
          input: JSON.stringify({
            delaySeconds: 60,
            reason: 'check back',
            prompt: 'check back',
          }),
        });
      const rootSteps = [
        toolCallResult({
          toolCallId: randomUUID(),
          toolName: 'CronCreate',
          input: JSON.stringify({ cron: '0 0 1 1 *', prompt: 'new year' }),
        }),
        wakeup(),
        wakeup(),
      ];
      const runtime = resources.use(
        await new AgentRuntime(
          defineAgent({
            name: 'root',
            instructions: [],
            model: new MockLanguageModelV4({
              doStream: async () => rootSteps.shift() ?? textResult('done'),
            }),
            sandbox: defineSandbox(new VirtualSandboxEnvironment()),
            plugins: [scheduled, conversationScheduling()],
          }),
        ).initialize(
          defineStack(async () => ({
            storage,
            clock: globalThis,
            bindings: [
              schedulesCapabilities.boss.bind(boss),
              schedulesCapabilities.transaction.bind(transaction),
              conversationSchedulingCapabilities.scheduler.bind(wakes),
              conversationSchedulingCapabilities.timezone.bind('UTC'),
              conversationSchedulingCapabilities.clock.bind(globalThis),
            ],
          })),
        ),
      );
      const app = new Hono<HttpEnv>();
      app.use(`${MOUNT}/*`, (context, next) => {
        context.set('userId', 'user-1');
        return next();
      });
      app.route(MOUNT, http(runtime));
      resources.use(await runtime.work());
      const sessionId = randomUUID();
      await completedTurn({ app, runtime }, sessionId, t.signal);
      const tasks = runtime.plugin(scheduled);
      const task = (target: ScheduleTarget) =>
        tasks.create('user-1', {
          idempotencyKey: randomUUID(),
          name: target.kind,
          prompt: 'yearly',
          recurrence: '0 0 1 1 *',
          timezone: 'UTC',
          executionConfig: { target },
        });
      const targeting = await task({
        kind: 'existing-conversation',
        chatId: sessionId,
      });
      const elsewhere = await task({ kind: 'new-conversation' });
      const before = await wakeStates(boss, wakeQueue);

      const response = await answer(await deleteSession(app, sessionId));

      assert.deepStrictEqual(
        {
          before,
          response,
          wakes: await wakeStates(boss, wakeQueue),
          tasks: {
            targeting: (await tasks.get('user-1', targeting.id)).status,
            elsewhere: (await tasks.get('user-1', elsewhere.id)).status,
          },
        },
        {
          // The cron, the dynamic wake and the dynamic wake it replaced.
          before: ['created', 'created', 'created'],
          response: deleted,
          // The replaced wake, whose cancel failed, is still armed.
          wakes: ['cancelled', 'cancelled', 'created'],
          tasks: { targeting: 'archived', elsewhere: 'active' },
        },
      );
      const handled = await waitFor(
        async () => {
          const states = await wakeStates(boss, wakeQueue);
          assert.ok(!states.includes('created'));
          assert.ok(!states.includes('active'));
          return states;
        },
        { signal: t.signal, interval: 500 },
      );
      assert.deepStrictEqual(
        { handled, chat: await storage.store.getChat(sessionId) },
        { handled: ['cancelled', 'cancelled'], chat: undefined },
      );
    });

    test(`${name}: DELETE /session/:sessionId of a session with a running turn cancels the turn, so its model is aborted while the turn's stream reads cancelled, and once the turn has settled no chat of the session is left`, async (t) => {
      await using resources = new AsyncDisposableStack();
      const { storage } = await open(resources);
      const turn = Promise.withResolvers<string>();
      const modelCalled: PromiseWithResolvers<void> = Promise.withResolvers();
      const statusAtAbort = Promise.withResolvers<string | undefined>();
      const { app, runtime } = await serveAgent(
        resources,
        { storage, clock: globalThis },
        {
          name: 'root',
          model: new MockLanguageModelV4({
            doStream: ({ abortSignal }) => {
              modelCalled.resolve();
              assert.ok(abortSignal, 'the model call carries an abort signal');
              abortSignal.addEventListener(
                'abort',
                () =>
                  statusAtAbort.resolve(
                    turn.promise.then((turnId) =>
                      storage.streams.store.getStreamStatus(turnId),
                    ),
                  ),
                { once: true },
              );
              return untilAborted(new Promise<never>(() => {}), abortSignal);
            },
          }),
          sandbox: defineSandbox(new VirtualSandboxEnvironment()),
        },
      );
      // Disposed again by the test once the DELETE answers; a second dispose does nothing.
      const workers = resources.use(await runtime.work());
      const sessionId = randomUUID();
      const root = { chatId: sessionId, userId: 'user-1' };
      const turnId = await startTurn(app, sessionId);
      turn.resolve(turnId);
      // The stream reads running from setup on, before the model is called.
      await untilAborted(modelCalled.promise, t.signal);

      const response = await answer(await deleteSession(app, sessionId));
      const aborted = await untilAborted(statusAtAbort.promise, t.signal);
      // Disposing the workers waits for every turn they run to settle.
      await workers[Symbol.asyncDispose]();

      assert.deepStrictEqual(
        {
          response,
          aborted,
          chat: await storage.store.getChat(root.chatId),
          session: await answer(
            await app.request(`${MOUNT}/session/${sessionId}`),
          ),
        },
        {
          response: deleted,
          aborted: 'cancelled',
          chat: undefined,
          session: sessionNotFound(sessionId),
        },
      );
    });

    test(`${name}: DELETE /session/:sessionId waits at most 10 s for a running turn that ignores its abort, then deletes the session, and when that turn fails afterwards, settling it as an orphan leaves no chat of the session behind`, async (t) => {
      await using resources = new AsyncDisposableStack();
      const { storage, boss } = await open(resources);
      const stall = stallingDiscovery();
      const { app, runtime } = await serveAgent(
        resources,
        { storage, clock: globalThis },
        {
          name: 'root',
          model: new MockLanguageModelV4({
            doStream: async () => textResult('never reached'),
          }),
          sandbox: defineSandbox(stall.environment),
        },
      );
      resources.use(await runtime.work());
      const sessionId = randomUUID();
      const root = { chatId: sessionId, userId: 'user-1' };
      await startTurn(app, sessionId);
      await untilAborted(stall.entered, t.signal);

      const started = performance.now();
      const response = await answer(await deleteSession(app, sessionId));
      const elapsed = performance.now() - started;
      stall.fail();
      const settled = await settledOrphans(boss, sessionId, t.signal);

      assert.deepStrictEqual(
        {
          response,
          waited: elapsed >= SHUTDOWN_TIMEOUT_MS,
          bounded: elapsed < SHUTDOWN_TIMEOUT_MS + SHUTDOWN_MARGIN_MS,
          settled,
          chat: await storage.store.getChat(root.chatId),
          history: historySchema
            .parse(await (await app.request(`${MOUNT}/history`)).json())
            .map(({ chatId }) => chatId),
          session: await answer(
            await app.request(`${MOUNT}/session/${sessionId}`),
          ),
        },
        {
          response: deleted,
          waited: true,
          bounded: true,
          settled: ['completed'],
          chat: undefined,
          history: [],
          session: sessionNotFound(sessionId),
        },
      );
    });

    test(`${name}: a running turn that fails while its session's DELETE waits for it leaves no job of the session in the turn queue once the DELETE answers`, async (t) => {
      await using resources = new AsyncDisposableStack();
      const { storage, boss } = await open(resources);
      const turn = Promise.withResolvers<string>();
      // The turn's sandbox fails it once the DELETE has cancelled its stream.
      const stall = stallingDiscovery(async () => {
        const turnId = await turn.promise;
        await waitFor(
          async () =>
            assert.equal(
              await storage.streams.store.getStreamStatus(turnId),
              'cancelled',
            ),
          { signal: t.signal },
        );
      });
      const { app, runtime } = await serveAgent(
        resources,
        { storage, clock: globalThis },
        {
          name: 'root',
          model: new MockLanguageModelV4({
            doStream: async () => textResult('never reached'),
          }),
          sandbox: defineSandbox(stall.environment),
        },
      );
      resources.use(await runtime.work());
      const sessionId = randomUUID();
      turn.resolve(await startTurn(app, sessionId));
      await untilAborted(stall.entered, t.signal);

      const response = await answer(await deleteSession(app, sessionId));
      const turns = await boss.findJobs('zukhruf-turns', { key: sessionId });
      await settledOrphans(boss, sessionId, t.signal, { orphanOptional: true });

      assert.deepStrictEqual(
        { response, turns: turns.map(({ state }) => state) },
        { response: deleted, turns: [] },
      );
    });

    test(`${name}: DELETE /session/:sessionId of a session waiting on a tool approval, with a follow-up turn parked behind it, removes the parked turn's job, so resuming the session's parked turns revives nothing and neither turn runs`, async (t) => {
      await using resources = new AsyncDisposableStack();
      const { storage, boss } = await open(resources);
      let modelCalls = 0;
      const { app, runtime } = await serveAgent(
        resources,
        { storage, clock: globalThis },
        {
          name: 'root',
          model: new MockLanguageModelV4({
            doStream: async () => {
              modelCalls += 1;
              return toolCallResult({
                toolCallId: randomUUID(),
                toolName: 'bash',
                input: JSON.stringify({
                  command: 'echo approved',
                  reasoning: 'a command the user approves',
                }),
              });
            },
          }),
          toolApproval: { bash: 'user-approval' },
          sandbox: defineSandbox(new VirtualSandboxEnvironment()),
        },
      );
      resources.use(await runtime.work());
      const sessionId = randomUUID();
      const root = { chatId: sessionId, userId: 'user-1' };
      await startTurn(app, sessionId);
      await waitFor(
        async () =>
          assert.deepStrictEqual(
            await runtime.observe(root).conversationStatus(),
            { type: 'active', activeFlags: ['waitingOnApproval'] },
          ),
        { signal: t.signal },
      );
      await startTurn(app, sessionId);
      const parked = await waitFor(
        async () => {
          const states = (
            await boss.findJobs('zukhruf-turns', { key: sessionId })
          ).map(({ state }) => state);
          assert.deepStrictEqual(states, ['cancelled']);
          return states;
        },
        { signal: t.signal },
      );

      const response = await answer(await deleteSession(app, sessionId));
      await storage.queue.resumeParked(sessionId);

      assert.deepStrictEqual(
        {
          parked,
          response,
          turns: await boss.findJobs('zukhruf-turns', { key: sessionId }),
          modelCalls,
          chat: await storage.store.getChat(root.chatId),
        },
        {
          parked: ['cancelled'],
          response: deleted,
          turns: [],
          modelCalls: 1,
          chat: undefined,
        },
      );
    });

    test(`${name}: once DELETE /session/:sessionId has deleted a session, neither its id nor its sub-agent's comes back: a POST /session/:sessionId answers 404 on the deleting runtime and on a second runtime of the same storage, and enqueue, createSession and mail for either chat reject with ConversationNotFoundError, leaving no chat and no history item, while a new session id still starts`, async (t) => {
      await using resources = new AsyncDisposableStack();
      const { storage } = await open(resources);
      const sandbox = defineSandbox(new VirtualSandboxEnvironment());
      const agent = () => {
        const rootSteps = [spawnWorker()];
        return {
          name: 'root',
          model: new MockLanguageModelV4({
            doStream: async () => rootSteps.shift() ?? textResult('done'),
          }),
          sandbox,
          subagents: [worker(sandbox)],
        };
      };
      const first = await serveAgent(
        resources,
        { storage, clock: globalThis },
        agent(),
      );
      const second = await serveAgent(
        resources,
        { storage, clock: globalThis },
        agent(),
      );
      resources.use(await first.runtime.work({ concurrency: 2 }));
      resources.use(await second.runtime.work({ concurrency: 2 }));
      const sessionId = randomUUID();
      const root = { chatId: sessionId, userId: 'user-1' };
      await startTurn(first.app, sessionId);
      const child = await idleChild(first.app, storage, sessionId, t.signal);
      const refusal = async (operation: Promise<unknown>) =>
        operation.then(
          () => 'admitted',
          (error: unknown) => (Error.isError(error) ? error.name : 'rejected'),
        );
      const turn = () => ({
        message: {
          id: randomUUID(),
          role: 'user' as const,
          parts: [{ type: 'text' as const, text: 'again' }],
        },
        trigger: 'submit-message' as const,
      });

      const listChats = async (app: Hono<HttpEnv>) =>
        historySchema
          .parse(await (await app.request(`${MOUNT}/history`)).json())
          .map(({ chatId }) => chatId);
      const historyBefore = await listChats(second.app);
      const freshId = randomUUID();

      const response = await answer(await deleteSession(first.app, sessionId));
      const after = {
        freshPost: (await postTurn(second.app, freshId)).status,
        deletingRuntimePost: await answer(await postTurn(first.app, sessionId)),
        secondRuntimePost: await answer(await postTurn(second.app, sessionId)),
        rootTurn: await refusal(second.runtime.enqueue(root, turn())),
        childTurn: await refusal(second.runtime.enqueue(child, turn())),
        childSession: await refusal(second.runtime.createSession(child)),
        childMail: await refusal(
          second.runtime.deliver(
            createInterAgentCommunication({
              author: root,
              recipient: child,
              content: 'run again',
            }),
            MessageDeliveryModes.TriggerTurn,
          ),
        ),
      };

      assert.deepStrictEqual(
        {
          response,
          after,
          chats: {
            root: await storage.store.getChat(root.chatId),
            child: await storage.store.getChat(child.chatId),
          },
          historyBefore,
          history: await listChats(second.app),
        },
        {
          response: deleted,
          after: {
            freshPost: 202,
            deletingRuntimePost: sessionNotFound(sessionId),
            secondRuntimePost: sessionNotFound(sessionId),
            rootTurn: 'ConversationNotFoundError',
            childTurn: 'ConversationNotFoundError',
            childSession: 'ConversationNotFoundError',
            childMail: 'ConversationNotFoundError',
          },
          chats: { root: undefined, child: undefined },
          historyBefore: [sessionId],
          history: [freshId],
        },
      );
    });

    test(`${name}: once DELETE /session/:sessionId has deleted a session, an upload to it and a read of a file uploaded before the delete answer 404 on the deleting runtime, which holds no sandbox handle, and on a second runtime of the same storage, and no container is opened for the session, while a new session id still takes an upload`, async (t) => {
      const namespace = `tombstone-${randomUUID()}`;
      try {
        await using resources = new AsyncDisposableStack();
        const { storage } = await open(resources);
        const host = () =>
          uploadsAgent(
            resources,
            storage,
            defineSandbox(
              new DockerSandboxEnvironment({ namespace, container: defaults }),
              { idleTimeoutMs: false },
            ),
          );
        const a = await host();
        const b = await host();
        resources.use(await a.runtime.work());
        const sessionId = randomUUID();
        await completedTurn(a, sessionId, t.signal);
        const uploaded = await upload(a.app, sessionId);
        const held = uploaded.status;
        const { url } = receiptSchema.parse(await uploaded.json());
        const before = (await namespaceContainers(namespace, sessionId)).length;

        const response = await answer(await deleteSession(a.app, sessionId));
        const after = {
          deletingRuntimeUpload: await answer(await upload(a.app, sessionId)),
          deletingRuntimeRead: await answer(await a.app.request(url)),
          secondRuntimeUpload: await answer(await upload(b.app, sessionId)),
          secondRuntimeRead: await answer(await b.app.request(url)),
          freshUpload: (await upload(b.app, randomUUID())).status,
        };

        assert.deepStrictEqual(
          {
            held,
            before,
            response,
            after,
            containers: (await namespaceContainers(namespace, sessionId))
              .length,
            chat: await storage.store.getChat(sessionId),
          },
          {
            held: 201,
            before: 1,
            response: deleted,
            after: {
              deletingRuntimeUpload: sessionNotFound(sessionId),
              deletingRuntimeRead: sessionNotFound(sessionId),
              secondRuntimeUpload: sessionNotFound(sessionId),
              secondRuntimeRead: sessionNotFound(sessionId),
              freshUpload: 201,
            },
            containers: 0,
            chat: undefined,
          },
        );
      } finally {
        await removeNamespace(namespace);
      }
    });
  }),
);

const UPLOADS = '/workspace/uploads';
const PNG_PIXEL = Uint8Array.fromBase64(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
);
const receiptSchema = z.looseObject({ url: z.string() });

/** One host process on the database, with its own pool, pg-boss and held sandboxes, serving the root agent and its uploads over HTTP. */
async function uploadsHost(
  resources: AsyncDisposableStack,
  database: PostgresDatabase,
  sandbox: AgentDeclaration['sandbox'],
) {
  const { storage } = await postgresStorage(resources, database);
  return uploadsAgent(resources, storage, sandbox);
}

/** A runtime of the root agent on `storage`, with its own held sandboxes, serving the agent and its uploads over HTTP. */
function uploadsAgent(
  resources: AsyncDisposableStack,
  storage: AgentStorage,
  sandbox: AgentDeclaration['sandbox'],
) {
  const uploaded = uploads({ directory: UPLOADS });
  return serveAgent(
    resources,
    { storage, clock: globalThis },
    {
      name: 'root',
      model: new MockLanguageModelV4({
        doStream: async () => textResult('done'),
      }),
      sandbox,
      plugins: [uploaded],
    },
    uploadsHttp(uploaded, { maxBytes: 4096 }),
  );
}

function upload(app: Hono<HttpEnv>, sessionId: string) {
  return app.request(`${MOUNT}/session/${sessionId}/uploads`, {
    method: 'POST',
    headers: {
      'content-type': 'image/png',
      [UPLOAD_FILENAME_HEADER]: 'pixel.png',
    },
    body: PNG_PIXEL,
  });
}

test("postgres: a host still holding the sandbox handle of a session another host deleted, and a host that never held one, answer 404 to the session's next upload and turn and open no container for it", async (t) => {
  const namespace = `stale-${randomUUID()}`;
  try {
    await using resources = new AsyncDisposableStack();
    const database = resources.use(await testPostgres.database());
    // Two host processes on one database, each with its own pool, pg-boss,
    // environment and held sandboxes.
    const host = () =>
      uploadsHost(
        resources,
        database,
        defineSandbox(
          new DockerSandboxEnvironment({ namespace, container: defaults }),
          { idleTimeoutMs: false },
        ),
      );
    const a = await host();
    const b = await host();
    const c = await host();
    resources.use(await a.runtime.work());
    const sessionId = randomUUID();
    await completedTurn(a, sessionId, t.signal);
    // B's upload opens the session's container, so B holds a handle to it.
    const held = (await upload(b.app, sessionId)).status;
    const before = (await namespaceContainers(namespace, sessionId)).length;

    const response = await answer(await deleteSession(a.app, sessionId));
    const stale = await answer(await upload(b.app, sessionId));
    const neverHeld = await answer(await upload(c.app, sessionId));
    const staleTurn = await answer(await postTurn(c.app, sessionId));

    assert.deepStrictEqual(
      {
        held,
        before,
        response,
        stale,
        neverHeld,
        staleTurn,
        containers: (await namespaceContainers(namespace, sessionId)).length,
      },
      {
        held: 201,
        before: 1,
        response: deleted,
        stale: sessionNotFound(sessionId),
        neverHeld: sessionNotFound(sessionId),
        staleTurn: sessionNotFound(sessionId),
        containers: 0,
      },
    );
  } finally {
    await removeNamespace(namespace);
  }
});

test("postgres: while a DELETE cut short after removing the session's container leaves the session being deleted, an upload and a read of an uploaded file answer 404 on a host that still holds the session's sandbox handle, an upload answers 404 on the deleting host, which holds none, a turn answers 404, and no container is opened for the session; a second DELETE finishes the delete", async (t) => {
  const namespace = `cut-short-${randomUUID()}`;
  try {
    await using resources = new AsyncDisposableStack();
    const database = resources.use(await testPostgres.database());
    const docker = new DockerSandboxEnvironment({
      namespace,
      container: defaults,
    });
    let engineFails = true;
    const failingAfterRemoval: SandboxEnvironment = {
      open: (chat) => docker.open(chat),
      resume: (chat) => docker.resume(chat),
      delete: async (chat) => {
        await docker.delete(chat);
        if (engineFails) {
          engineFails = false;
          throw new Error('the engine failed after removing the container');
        }
      },
    };
    const a = await uploadsHost(
      resources,
      database,
      defineSandbox(failingAfterRemoval),
    );
    const b = await uploadsHost(
      resources,
      database,
      defineSandbox(
        new DockerSandboxEnvironment({ namespace, container: defaults }),
        { idleTimeoutMs: false },
      ),
    );
    resources.use(await a.runtime.work());
    const sessionId = randomUUID();
    await completedTurn(a, sessionId, t.signal);
    const uploaded = await upload(b.app, sessionId);
    const held = uploaded.status;
    const { url } = receiptSchema.parse(await uploaded.json());
    const before = (await namespaceContainers(namespace, sessionId)).length;

    const cutShort = (await deleteSession(a.app, sessionId)).status;
    const meanwhile = {
      heldUpload: await answer(await upload(b.app, sessionId)),
      heldRead: await answer(await b.app.request(url)),
      deletingHostUpload: await answer(await upload(a.app, sessionId)),
      turn: await answer(await postTurn(b.app, sessionId)),
      containers: (await namespaceContainers(namespace, sessionId)).length,
    };
    const retried = await answer(await deleteSession(a.app, sessionId));

    assert.deepStrictEqual(
      {
        held,
        before,
        cutShort,
        meanwhile,
        retried,
        containers: (await namespaceContainers(namespace, sessionId)).length,
      },
      {
        held: 201,
        before: 1,
        cutShort: 500,
        meanwhile: {
          heldUpload: sessionNotFound(sessionId),
          heldRead: sessionNotFound(sessionId),
          deletingHostUpload: sessionNotFound(sessionId),
          turn: sessionNotFound(sessionId),
          containers: 0,
        },
        retried: deleted,
        containers: 0,
      },
    );
  } finally {
    await removeNamespace(namespace);
  }
});

test("postgres: a turn admitted before its session's DELETE that reaches its sandbox only after the deleting host removed the session's container, while the session's rows are still there, finds its held sandbox gone and fails on the host that holds the handle, without opening the session again or creating a container; the DELETE waited at most 10 s for that turn", async (t) => {
  const namespace = `reopen-${randomUUID()}`;
  try {
    await using resources = new AsyncDisposableStack();
    const database = resources.use(await testPostgres.database());
    const sessionId = randomUUID();
    let holdResume = false;
    const resumeHeld: PromiseWithResolvers<void> = Promise.withResolvers();
    const sandboxGone: PromiseWithResolvers<void> = Promise.withResolvers();
    // The DELETE reaches the sandbox only once it has stopped waiting for
    // the turn; what it does after that is no part of the wait.
    const waitEnded = Promise.withResolvers<number>();
    let holderOpens = 0;
    const resumes: string[] = [];
    const holderDocker = new DockerSandboxEnvironment({
      namespace,
      container: defaults,
    });
    // The holder's borrow of a held handle resumes it; once armed, that
    // resume waits until the deleting host has removed the container.
    const holderEnvironment: SandboxEnvironment = {
      open: async (chat) => {
        holderOpens += 1;
        const sandbox = await holderDocker.open(chat);
        return new Proxy(sandbox, {
          get: (target, property): unknown => {
            if (property === 'resume' && holdResume) {
              return async () => {
                resumeHeld.resolve();
                await sandboxGone.promise;
                try {
                  await target.resume();
                  resumes.push('running');
                } catch (error) {
                  resumes.push(Error.isError(error) ? error.name : 'rejected');
                  throw error;
                }
              };
            }
            const value: unknown = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
      resume: (chat) => holderDocker.resume(chat),
      delete: (chat) => holderDocker.delete(chat),
    };
    const holder = await postgresStorage(resources, database);
    const deleterDocker = new DockerSandboxEnvironment({
      namespace,
      container: defaults,
    });
    // After removing the container, the deleting host lets the holder's turn
    // reach its sandbox and waits for that turn to settle, however it ends,
    // before the rows go.
    const deleterEnvironment: SandboxEnvironment = {
      open: (chat) => deleterDocker.open(chat),
      resume: (chat) => deleterDocker.resume(chat),
      delete: async (chat) => {
        waitEnded.resolve(performance.now());
        await deleterDocker.delete(chat);
        sandboxGone.resolve();
        await settledOrphans(holder.boss, sessionId, t.signal, {
          orphanOptional: true,
        });
      },
    };
    const model = () =>
      new MockLanguageModelV4({ doStream: async () => textResult('done') });
    const holding = await serveAgent(
      resources,
      { storage: holder.storage, clock: globalThis },
      {
        name: 'root',
        model: model(),
        sandbox: defineSandbox(holderEnvironment),
      },
    );
    const deleting = await serveAgent(
      resources,
      {
        storage: (await postgresStorage(resources, database)).storage,
        clock: globalThis,
      },
      {
        name: 'root',
        model: model(),
        sandbox: defineSandbox(deleterEnvironment),
      },
    );
    resources.use(await holding.runtime.work());
    // The first turn opens the session's container on the holder, which
    // keeps the handle.
    await completedTurn(holding, sessionId, t.signal);
    holdResume = true;
    await startTurn(holding.app, sessionId);
    await untilAborted(resumeHeld.promise, t.signal);

    const started = performance.now();
    const response = await answer(await deleteSession(deleting.app, sessionId));
    const waitedForTurn = (await waitEnded.promise) - started;
    // A turn the holder's borrow refused dead-letters; one it reopened for
    // would see its cancelled stream and end without one.
    const orphans = (
      await holder.boss.findJobs<{ chatId: string }>('zukhruf-turns-dead')
    )
      .filter(({ data }) => data.chatId === sessionId)
      .map(({ state }) => state);

    assert.deepStrictEqual(
      {
        response,
        waited: waitedForTurn >= SHUTDOWN_TIMEOUT_MS,
        bounded: waitedForTurn < SHUTDOWN_TIMEOUT_MS + SHUTDOWN_MARGIN_MS,
        resumes,
        orphans,
        holderOpens,
        containers: (await namespaceContainers(namespace, sessionId)).length,
        chat: await holder.storage.store.getChat(sessionId),
      },
      {
        response: deleted,
        waited: true,
        bounded: true,
        resumes: ['SandboxNotFoundError'],
        orphans: ['completed'],
        holderOpens: 1,
        containers: 0,
        chat: undefined,
      },
    );
  } finally {
    await removeNamespace(namespace);
  }
});

test("postgres: GET /events on a host that did not delete the session tells the owner that another host's DELETE /session/:sessionId deleted the session and its sub-agent's chat", async (t) => {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  const host = async (agent: Parameters<typeof serveAgent>[2]) => {
    const { storage, boss } = await postgresStorage(resources, database);
    return {
      storage,
      ...(await serveAgent(
        resources,
        {
          storage,
          clock: globalThis,
          conversationStatusChanges: new PgBossConversationStatusChangeSource(
            boss,
          ),
        },
        agent,
      )),
    };
  };
  const sandbox = defineSandbox(new VirtualSandboxEnvironment());
  const rootSteps = [spawnWorker()];
  const deleting = await host({
    name: 'root',
    model: new MockLanguageModelV4({
      doStream: async () => rootSteps.shift() ?? textResult('done'),
    }),
    sandbox,
    subagents: [worker(sandbox)],
  });
  const observing = await host({
    name: 'root',
    model: new MockLanguageModelV4({
      doStream: async () => textResult('done'),
    }),
    sandbox,
    subagents: [worker(sandbox)],
  });
  resources.use(await deleting.runtime.work({ concurrency: 2 }));
  const sessionId = randomUUID();
  await startTurn(deleting.app, sessionId);
  const child = await idleChild(
    deleting.app,
    deleting.storage,
    sessionId,
    t.signal,
  );
  // The stream ends when the test's limit aborts it.
  const subscription = await observing.app.request(`${MOUNT}/events`, {
    signal: t.signal,
  });
  const events = ownerEvents(subscription);
  const first = await events.next();

  const response = await answer(await deleteSession(deleting.app, sessionId));
  const lifecycle: Record<string, unknown>[] = [];
  for await (const event of events) {
    if (event.lifecycle === undefined) continue;
    lifecycle.push(event);
    if (lifecycle.length === 2) break;
  }

  const change = (id: string) => ({
    type: 'change',
    resource: 'conversation',
    id,
    lifecycle: 'deleted',
  });
  assert.deepStrictEqual(
    {
      first: first.value,
      response,
      lifecycle: lifecycle.toSorted((left, right) =>
        String(left.id).localeCompare(String(right.id)),
      ),
    },
    {
      first: { type: 'ready' },
      response: deleted,
      lifecycle: [change(sessionId), change(child.chatId)].toSorted(
        (left, right) => left.id.localeCompare(right.id),
      ),
    },
  );
});
