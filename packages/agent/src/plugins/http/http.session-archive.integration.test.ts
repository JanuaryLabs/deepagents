import type { LanguageModelV4Prompt } from '@ai-sdk/provider';
import { untilAborted } from '@zukhruf/async';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { TemporaryFiles } from '@zukhruf/fs';
import { describe, test } from '@zukhruf/parameterized-test';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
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
import { type HttpEnv, http } from '@deepagents/agent/http';
import {
  type ScheduledTaskTransaction,
  ScheduledTasks,
  schedules,
  schedulesCapabilities,
} from '@deepagents/agent/schedules';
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
    database: new PostgresDatabase(new NodePostgresQueryable(options.pool), {
      schema: 'public',
    }),
  });
}

const MOUNT = '/zukhruf/v1';

const testPostgres = new Postgres({ environment: process.env });

const acceptedBodySchema = z.looseObject({ turnId: z.string() });
const historyItemSchema = z.looseObject({
  chatId: z.string(),
  userId: z.string(),
  messageCount: z.number(),
  archivedAt: z.number().optional(),
  status: z.looseObject({ type: z.string() }),
  children: z.array(
    z.looseObject({ chatId: z.string(), path: z.string(), state: z.string() }),
  ),
});
const historySchema = z.array(historyItemSchema);
const sessionSchema = z.looseObject({
  messages: z.array(
    z.looseObject({
      role: z.string(),
      parts: z.array(z.looseObject({ type: z.string() })),
    }),
  ),
});
const turnsSchema = z.looseObject({
  turns: z.array(z.looseObject({ turnId: z.string(), status: z.string() })),
});
const archivedAtSchema = z.looseObject({
  zukhruf: z.looseObject({ archivedAt: z.number().optional() }),
});
const cronStateSchema = z.looseObject({
  zukhruf: z.looseObject({
    scheduling: z.looseObject({
      cron: z.record(
        z.string(),
        z.looseObject({ generation: z.number(), nextRunAt: z.number() }),
      ),
      dispatching: z.unknown().optional(),
    }),
  }),
});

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
    open: async (resources: AsyncDisposableStack) => {
      const database = resources.use(await testPostgres.database());
      const boss = new PgBoss({ connectionString: database.connectionString });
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
    },
  },
] satisfies {
  name: string;
  open(resources: AsyncDisposableStack): Promise<{
    storage: AgentStorage;
    boss: PgBoss;
    transaction: ScheduledTaskTransaction;
  }>;
}[];

/** A runtime of `agent` on the stack's parts, served as http(runtime) for user-1. */
async function serveAgent(
  resources: AsyncDisposableStack,
  stack: Awaited<ReturnType<AgentStack>>,
  agent: Pick<
    AgentDeclaration,
    'name' | 'model' | 'sandbox' | 'subagents' | 'plugins'
  >,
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
  app.route(MOUNT, http(runtime));
  return { app, runtime };
}

function postTurn(app: Hono<HttpEnv>, sessionId: string, text = 'Hello') {
  return app.request(`${MOUNT}/session/${sessionId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      message: {
        id: `message-${randomUUID()}`,
        role: 'user',
        parts: [{ type: 'text', text }],
      },
      trigger: 'submit-message',
    }),
  });
}

async function startTurn(app: Hono<HttpEnv>, sessionId: string, text?: string) {
  const response = await postTurn(app, sessionId, text);
  assert.equal(response.status, 202);
  return acceptedBodySchema.parse(await response.json()).turnId;
}

/** Waits until the turn's stream reads `status`. */
function turnStatus(
  runtime: AgentHost,
  conversation: { chatId: string; userId: string },
  turnId: string,
  status: string,
  signal: AbortSignal,
) {
  return waitFor(
    async () =>
      assert.equal(
        (await runtime.observe(conversation).status(turnId))?.status,
        status,
      ),
    { signal },
  );
}

function archive(app: Hono<HttpEnv>, sessionId: string, userId = 'user-1') {
  return app.request(`${MOUNT}/session/${sessionId}/archive`, {
    method: 'POST',
    headers: { 'x-user-id': userId },
  });
}

function unarchive(app: Hono<HttpEnv>, sessionId: string, userId = 'user-1') {
  return app.request(`${MOUNT}/session/${sessionId}/unarchive`, {
    method: 'POST',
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

async function historyIds(app: Hono<HttpEnv>, query = '') {
  return historySchema
    .parse(await (await app.request(`${MOUNT}/history${query}`)).json())
    .map(({ chatId }) => chatId);
}

/** The text of each user message of the session, in order. */
async function userTexts(app: Hono<HttpEnv>, sessionId: string) {
  const { messages } = sessionSchema.parse(
    await (await app.request(`${MOUNT}/session/${sessionId}`)).json(),
  );
  return messages
    .filter(({ role }) => role === 'user')
    .map(({ parts }) =>
      parts.map((part) => (part.type === 'text' ? part.text : '')).join(''),
    );
}

/** Each turn of GET /session/:sessionId with its status. */
async function turnStatuses(app: Hono<HttpEnv>, sessionId: string) {
  return turnsSchema
    .parse(await (await app.request(`${MOUNT}/session/${sessionId}`)).json())
    .turns.map(({ turnId, status }) => ({ turnId, status }));
}

/** The text of the last user message the model was sent. */
function lastUserText(prompt: LanguageModelV4Prompt): string {
  const message = prompt.findLast(({ role }) => role === 'user');
  if (message?.role !== 'user') return '';
  return message.content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('');
}

/**
 * Answers a model call with `done:<text>` for the last user text, except a
 * call whose text is `hold`: it calls `onHold` and runs until it is aborted.
 */
function answerOrHold(
  {
    prompt,
    abortSignal,
  }: { prompt: LanguageModelV4Prompt; abortSignal?: AbortSignal },
  onHold: () => void = () => {},
) {
  const text = lastUserText(prompt);
  if (text !== 'hold') return Promise.resolve(textResult(`done:${text}`));
  onHold();
  assert.ok(abortSignal, 'the model call carries an abort signal');
  return untilAborted(new Promise<never>(() => {}), abortSignal);
}

function holdingModel(onHold?: () => void) {
  return new MockLanguageModelV4({
    doStream: (options) => answerOrHold(options, onHold),
  });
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

/** The stored archivedAt of the chat, or undefined. */
async function storedArchivedAt(storage: AgentStorage, chatId: string) {
  return archivedAtSchema.parse((await storage.store.getChat(chatId))?.metadata)
    .zukhruf.archivedAt;
}

/** The next `count` lifecycle changes of the owner events, sorted by id. */
async function nextLifecycle(
  events: AsyncGenerator<Record<string, unknown>, undefined>,
  count: number,
) {
  const lifecycle: Record<string, unknown>[] = [];
  while (lifecycle.length < count) {
    const { value, done } = await events.next();
    assert.ok(!done);
    if (value.lifecycle !== undefined) lifecycle.push(value);
  }
  return lifecycle.toSorted((left, right) =>
    String(left.id).localeCompare(String(right.id)),
  );
}

/** Resolves once every job of the queue is done: pg-boss deletes a job its worker completed. */
function drained(boss: PgBoss, queue: string, signal: AbortSignal) {
  return waitFor(
    async () => {
      const jobs = await boss.findJobs(queue);
      assert.deepStrictEqual(jobs, []);
      return jobs;
    },
    { signal },
  );
}

function sessionArchived(sessionId: string) {
  return {
    status: 409,
    cacheControl: 'no-store',
    body: {
      error: 'Session is archived',
      cause: {
        code: 'zukhruf/session-archived',
        detail: `Session ${sessionId} is archived; unarchive it first`,
      },
    },
  };
}

const archived = { status: 204, cacheControl: 'no-store', body: null };

void describe.each(storages, ({ name, open }) =>
  describe(name, () => {
    test(`${name}: POST /session/:sessionId/archive hides the session from GET /history and lists it under ?archived=true while GET /session still reads it, refuses its turns and a second archive with 409 session-archived; POST /session/:sessionId/unarchive answers 200 with its history item, puts it back in GET /history and admits turns again, and a second unarchive answers 409 session-not-archived`, async (t) => {
      await using resources = new AsyncDisposableStack();
      const { storage } = await open(resources);
      const { app, runtime } = await serveAgent(
        resources,
        { storage, clock: globalThis },
        {
          name: 'root',
          model: holdingModel(),
          sandbox: defineSandbox(new VirtualSandboxEnvironment()),
        },
      );
      resources.use(await runtime.work());
      const sessionId = randomUUID();
      const unknownId = randomUUID();
      const root = { chatId: sessionId, userId: 'user-1' };
      await turnStatus(
        runtime,
        root,
        await startTurn(app, sessionId),
        'completed',
        t.signal,
      );

      const unknown = await answer(await archive(app, unknownId));
      const otherUser = (await archive(app, sessionId, 'user-2')).status;
      const first = await answer(await archive(app, sessionId));
      const hidden = await historyIds(app);
      const listedArchived = historySchema.parse(
        await (await app.request(`${MOUNT}/history?archived=true`)).json(),
      );
      const listedUnarchived = await historyIds(app, '?archived=false');
      const invalidFilter = (
        await app.request(`${MOUNT}/history?archived=maybe`)
      ).status;
      const read = (await app.request(`${MOUNT}/session/${sessionId}`)).status;
      const turn = await answer(await postTurn(app, sessionId));
      const second = await answer(await archive(app, sessionId));
      const otherUserUnarchive = (await unarchive(app, sessionId, 'user-2'))
        .status;
      const otherUserArchived = historySchema
        .parse(
          await (
            await app.request(`${MOUNT}/history?archived=true`, {
              headers: { 'x-user-id': 'user-2' },
            })
          ).json(),
        )
        .map(({ chatId }) => chatId);
      const restored = await answer(await unarchive(app, sessionId));
      const back = await historyIds(app);
      const nextTurn = (await postTurn(app, sessionId)).status;
      const again = await answer(await unarchive(app, sessionId));
      const item = historyItemSchema.parse(restored.body);

      assert.deepStrictEqual(
        {
          unknown: unknown.status,
          otherUser,
          otherUserUnarchive,
          otherUserArchived,
          first,
          hidden,
          listedArchived: listedArchived.map(({ chatId, archivedAt }) => ({
            chatId,
            archived: typeof archivedAt === 'number',
          })),
          listedUnarchived,
          invalidFilter,
          read,
          turn,
          second,
          restored: {
            status: restored.status,
            cacheControl: restored.cacheControl,
            item: {
              ...item,
              createdAt: typeof item.createdAt,
              updatedAt: typeof item.updatedAt,
            },
          },
          back,
          nextTurn,
          again,
        },
        {
          unknown: 404,
          otherUser: 404,
          otherUserUnarchive: 404,
          otherUserArchived: [],
          first: archived,
          hidden: [],
          listedArchived: [{ chatId: sessionId, archived: true }],
          listedUnarchived: [],
          invalidFilter: 400,
          read: 200,
          turn: sessionArchived(sessionId),
          second: sessionArchived(sessionId),
          restored: {
            status: 200,
            cacheControl: 'no-store',
            item: {
              chatId: sessionId,
              userId: 'user-1',
              preview: 'Hello',
              createdAt: 'number',
              updatedAt: 'number',
              messageCount: 2,
              status: { type: 'idle' },
              children: [],
            },
          },
          back: [sessionId],
          nextTurn: 202,
          again: {
            status: 409,
            cacheControl: 'no-store',
            body: {
              error: 'Session is not archived',
              cause: {
                code: 'zukhruf/session-not-archived',
                detail: `Session ${sessionId} is not archived`,
              },
            },
          },
        },
      );
    });

    test(`${name}: archiving a session interrupts its running turn and drops the turn queued behind it, which never runs, not even once the session is unarchived`, async (t) => {
      await using resources = new AsyncDisposableStack();
      const { storage, boss } = await open(resources);
      const held: PromiseWithResolvers<void> = Promise.withResolvers();
      const model = holdingModel(() => held.resolve());
      const { app, runtime } = await serveAgent(
        resources,
        { storage, clock: globalThis },
        {
          name: 'root',
          model,
          sandbox: defineSandbox(new VirtualSandboxEnvironment()),
        },
      );
      resources.use(await runtime.work());
      const sessionId = randomUUID();
      const root = { chatId: sessionId, userId: 'user-1' };
      const running = await startTurn(app, sessionId, 'hold');
      // The stream reads running from the claim on, before the model is called.
      await untilAborted(held.promise, t.signal);
      const whileHeld = (await runtime.observe(root).status(running))?.status;
      const queued = await startTurn(app, sessionId, 'queued behind');

      const response = await answer(await archive(app, sessionId));
      const whileArchived = {
        running: (await runtime.observe(root).status(running))?.status,
        queued: (await runtime.observe(root).status(queued))?.status,
        turns: await turnStatuses(app, sessionId),
        jobs: await drained(boss, 'zukhruf-turns', t.signal),
      };
      const restored = (await unarchive(app, sessionId)).status;
      const next = await startTurn(app, sessionId, 'next');
      await turnStatus(runtime, root, next, 'completed', t.signal);

      assert.deepStrictEqual(
        {
          whileHeld,
          response,
          whileArchived,
          restored,
          userTexts: await userTexts(app, sessionId),
          modelCalls: model.doStreamCalls.map(({ prompt }) =>
            lastUserText(prompt),
          ),
        },
        {
          whileHeld: 'running',
          response: archived,
          whileArchived: {
            running: 'cancelled',
            queued: 'cancelled',
            turns: [{ turnId: running, status: 'interrupted' }],
            jobs: [],
          },
          restored: 200,
          userTexts: ['hold', 'next'],
          modelCalls: ['hold', 'next'],
        },
      );
    });

    test(`${name}: archiving a session also interrupts its sub-agent's running turn and drops the sub-agent's turn queued behind it, while mail delivered to the sub-agent during that turn is kept and runs the sub-agent, and unarchiving runs nothing more`, async (t) => {
      await using resources = new AsyncDisposableStack();
      const { storage, boss } = await open(resources);
      const sandbox = defineSandbox(new VirtualSandboxEnvironment());
      const rootSteps = [spawnWorker()];
      let aborted = false;
      const workerHeld: PromiseWithResolvers<void> = Promise.withResolvers();
      const workerModel = new MockLanguageModelV4({
        doStream: async ({ abortSignal }) => {
          // The worker's second turn, woken by mail, runs until aborted.
          if (workerModel.doStreamCalls.length !== 2) {
            return textResult('worker done');
          }
          assert.ok(abortSignal, 'the model call carries an abort signal');
          workerHeld.resolve();
          try {
            return await untilAborted(
              new Promise<never>(() => {}),
              abortSignal,
            );
          } finally {
            aborted = true;
          }
        },
      });
      const { app, runtime } = await serveAgent(
        resources,
        { storage, clock: globalThis },
        {
          name: 'root',
          model: new MockLanguageModelV4({
            doStream: async () => rootSteps.shift() ?? textResult('done'),
          }),
          sandbox,
          subagents: [
            defineAgent({
              name: 'worker',
              instructions: [],
              sandbox,
              model: workerModel,
            }),
          ],
        },
      );
      resources.use(await runtime.work({ concurrency: 2 }));
      const sessionId = randomUUID();
      const root = { chatId: sessionId, userId: 'user-1' };
      await startTurn(app, sessionId);
      const child = await idleChild(app, storage, sessionId, t.signal);
      await runtime.deliver(
        createInterAgentCommunication({
          author: root,
          recipient: child,
          content: 'run until stopped',
        }),
        MessageDeliveryModes.TriggerTurn,
      );
      // The stream reads running from the claim on, before the turn's first
      // sampling step drains the mailbox: mail delivered before that step
      // joins this turn instead of waiting behind it.
      await untilAborted(workerHeld.promise, t.signal);
      const whileHeld = (await runtime.observe(child).status())?.status;
      const queued = await runtime.enqueue(child, {
        message: {
          id: `message-${randomUUID()}`,
          role: 'user',
          parts: [{ type: 'text', text: 'queued for worker' }],
        },
        trigger: 'submit-message',
      });
      await runtime.deliver(
        createInterAgentCommunication({
          author: root,
          recipient: child,
          content: 'mail behind',
        }),
        MessageDeliveryModes.TriggerTurn,
      );

      const response = await answer(await archive(app, sessionId));
      const whileArchived = {
        queued: (await runtime.observe(child).status(queued.id))?.status,
        jobs: await waitFor(
          async () => {
            assert.equal(workerModel.doStreamCalls.length, 3);
            assert.equal(await storage.queue.getTurnActivity(child), 'idle');
            const jobs = await boss.findJobs('zukhruf-turns', {
              key: child.chatId,
            });
            assert.deepStrictEqual(jobs, []);
            return jobs;
          },
          { signal: t.signal },
        ),
      };
      const restored = (await unarchive(app, sessionId)).status;
      const workerPrompts = workerModel.doStreamCalls.map(({ prompt }) =>
        lastUserText(prompt),
      );

      assert.deepStrictEqual(
        {
          whileHeld,
          response,
          aborted,
          whileArchived,
          restored,
          mailRan: workerPrompts[2]?.includes('mail behind'),
          queuedRan: workerPrompts.some((text) =>
            text.includes('queued for worker'),
          ),
          callsAfter: workerModel.doStreamCalls.length,
        },
        {
          whileHeld: 'running',
          response: archived,
          aborted: true,
          whileArchived: { queued: 'cancelled', jobs: [] },
          restored: 200,
          mailRan: true,
          queuedRan: false,
          callsAfter: 3,
        },
      );
    });

    test(`${name}: a sub-agent of an archived session still runs a turn when mail is delivered to it, staying archived, while the session stays hidden from GET /history`, async (t) => {
      await using resources = new AsyncDisposableStack();
      const { storage } = await open(resources);
      const sandbox = defineSandbox(new VirtualSandboxEnvironment());
      const rootSteps = [spawnWorker()];
      let workerTurns = 0;
      const { app, runtime } = await serveAgent(
        resources,
        { storage, clock: globalThis },
        {
          name: 'root',
          model: new MockLanguageModelV4({
            doStream: async () => rootSteps.shift() ?? textResult('done'),
          }),
          sandbox,
          subagents: [
            defineAgent({
              name: 'worker',
              instructions: [],
              sandbox,
              model: new MockLanguageModelV4({
                doStream: async () => {
                  workerTurns += 1;
                  return textResult('worker done');
                },
              }),
            }),
          ],
        },
      );
      resources.use(await runtime.work({ concurrency: 2 }));
      const sessionId = randomUUID();
      const root = { chatId: sessionId, userId: 'user-1' };
      await startTurn(app, sessionId);
      const child = await idleChild(app, storage, sessionId, t.signal);
      const childArchive = (await archive(app, child.chatId)).status;
      const response = await answer(await archive(app, sessionId));
      // Read from storage: no public surface lists a sub-agent's archive mark.
      const childArchivedAt = await storedArchivedAt(storage, child.chatId);

      await runtime.deliver(
        createInterAgentCommunication({
          author: root,
          recipient: child,
          content: 'run again',
        }),
        MessageDeliveryModes.TriggerTurn,
      );
      const turns = await waitFor(
        async () => {
          assert.equal(workerTurns, 2);
          assert.equal(await storage.queue.getTurnActivity(child), 'idle');
          assert.equal(
            (await runtime.observe(child).status())?.status,
            'completed',
          );
          return workerTurns;
        },
        { signal: t.signal },
      );

      assert.deepStrictEqual(
        {
          childArchive,
          response,
          archivedBefore: typeof childArchivedAt,
          turns,
          archivedAfter: await storedArchivedAt(storage, child.chatId),
          history: await historyIds(app),
          archivedHistory: await historyIds(app, '?archived=true'),
        },
        {
          childArchive: 404,
          response: archived,
          archivedBefore: 'number',
          turns: 2,
          archivedAfter: childArchivedAt,
          history: [],
          archivedHistory: [sessionId],
        },
      );
    });

    test(`${name}: GET /events tells the owner that the session and its sub-agent's chat were archived, then unarchived, with one lifecycle change for each`, async (t) => {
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
          subagents: [
            defineAgent({
              name: 'worker',
              instructions: [],
              sandbox,
              model: new MockLanguageModelV4({
                doStream: async () => textResult('worker done'),
              }),
            }),
          ],
        },
      );
      resources.use(await runtime.work({ concurrency: 2 }));
      const sessionId = randomUUID();
      await startTurn(app, sessionId);
      const child = await idleChild(app, storage, sessionId, t.signal);
      // The stream ends when the test's limit aborts it.
      const events = ownerEvents(
        await app.request(`${MOUNT}/events`, { signal: t.signal }),
      );
      const ready = (await events.next()).value;

      const archiveResponse = (await archive(app, sessionId)).status;
      const archivedEvents = await nextLifecycle(events, 2);
      const unarchiveResponse = (await unarchive(app, sessionId)).status;
      const unarchivedEvents = await nextLifecycle(events, 2);

      const change = (id: string, lifecycle: string) => ({
        type: 'change',
        resource: 'conversation',
        id,
        lifecycle,
      });
      const both = (lifecycle: string) =>
        [
          change(sessionId, lifecycle),
          change(child.chatId, lifecycle),
        ].toSorted((left, right) => left.id.localeCompare(right.id));
      assert.deepStrictEqual(
        {
          ready,
          archiveResponse,
          archivedEvents,
          unarchiveResponse,
          unarchivedEvents,
        },
        {
          ready: { type: 'ready' },
          archiveResponse: 204,
          archivedEvents: both('archived'),
          unarchiveResponse: 200,
          unarchivedEvents: both('unarchived'),
        },
      );
    });

    test(`${name}: an archived session runs nothing on its own: a schedules run that targets it fails with the session archived, and a cron occurrence of it that falls due is skipped while its availability follow-up finishes without a retry and the cron is kept; once unarchived, the next schedules run and the cron's next occurrence run in it`, async (t) => {
      await using resources = new AsyncDisposableStack();
      const { storage, boss, transaction } = await open(resources);
      await ScheduledTasks.install({ boss, transaction });
      const scheduled = schedules({
        queue: `scheduled-${randomUUID()}`,
        reconciliationIntervalMs: 50,
      });
      const wakes = new PgBossWakeScheduler<SchedulingWake>(boss, {
        queue: `scheduling-${randomUUID()}`,
        pollingIntervalSeconds: 0.5,
      });
      await wakes.initialize();
      // Years ahead of real time, so no wake comes due on its own: each
      // occurrence falls due only when the test moves this clock past it.
      let now = Date.parse('2030-01-01T00:00:00Z');
      const clock = { Date: { now: () => now } };
      let modelCalls = 0;
      const { app, runtime } = await serveAgent(
        resources,
        {
          storage,
          clock: globalThis,
          bindings: [
            schedulesCapabilities.boss.bind(boss),
            schedulesCapabilities.transaction.bind(transaction),
            conversationSchedulingCapabilities.scheduler.bind(wakes),
            conversationSchedulingCapabilities.timezone.bind('UTC'),
            conversationSchedulingCapabilities.clock.bind(clock),
          ],
        },
        {
          name: 'root',
          model: new MockLanguageModelV4({
            doStream: async (options) => {
              modelCalls += 1;
              if (modelCalls === 1) {
                return toolCallResult({
                  toolCallId: randomUUID(),
                  toolName: 'CronCreate',
                  input: JSON.stringify({
                    cron: '0 12 * * *',
                    prompt: 'daily',
                  }),
                });
              }
              return answerOrHold(options, () => {
                // The occurrence falls due while this turn runs, so only the
                // turn's settle, after the archive, finds it due.
                now = Date.parse('2030-01-01T12:01:00Z');
              });
            },
          }),
          sandbox: defineSandbox(new VirtualSandboxEnvironment()),
          plugins: [scheduled, conversationScheduling()],
        },
      );
      resources.use(await runtime.work());
      const sessionId = randomUUID();
      const root = { chatId: sessionId, userId: 'user-1' };
      const availabilityQueue = 'zukhruf-turns-settle-conversation-scheduling';
      await turnStatus(
        runtime,
        root,
        await startTurn(app, sessionId, 'create cron'),
        'completed',
        t.signal,
      );
      await drained(boss, availabilityQueue, t.signal);
      const tasks = runtime.plugin(scheduled);
      const task = await tasks.create('user-1', {
        idempotencyKey: randomUUID(),
        name: 'targeting',
        prompt: 'yearly',
        recurrence: '0 0 1 1 *',
        timezone: 'UTC',
        executionConfig: {
          target: { kind: 'existing-conversation', chatId: sessionId },
        },
      });
      const holding = await startTurn(app, sessionId, 'hold');
      await turnStatus(runtime, root, holding, 'running', t.signal);

      const response = await answer(await archive(app, sessionId));
      await turnStatus(runtime, root, holding, 'cancelled', t.signal);
      await drained(boss, availabilityQueue, t.signal);
      const cron = Object.values(
        cronStateSchema.parse(
          (await storage.store.getChat(sessionId))?.metadata,
        ).zukhruf.scheduling.cron,
      );
      const dispatching = cronStateSchema.parse(
        (await storage.store.getChat(sessionId))?.metadata,
      ).zukhruf.scheduling.dispatching;
      const refusedRun = await tasks.runNow('user-1', task.id, randomUUID());
      const refused = await waitFor(
        async () => {
          const run = await tasks.getRun('user-1', refusedRun.id);
          assert.equal(run.status, 'failed');
          return run.error;
        },
        { signal: t.signal },
      );
      const textsWhileArchived = await userTexts(app, sessionId);

      const restored = (await unarchive(app, sessionId)).status;
      now = Date.parse('2030-01-02T12:01:00Z');
      const resumedRun = await tasks.runNow('user-1', task.id, randomUUID());
      const resumed = await waitFor(
        async () => {
          const run = await tasks.getRun('user-1', resumedRun.id);
          assert.equal(run.status, 'completed');
          assert.deepStrictEqual((await userTexts(app, sessionId)).slice(2), [
            'yearly',
            'daily',
          ]);
          return run.status;
        },
        { signal: t.signal },
      );

      assert.deepStrictEqual(
        {
          response,
          cron: cron.map(({ generation, nextRunAt }) => ({
            generation,
            nextRunAt: new Date(nextRunAt).toISOString(),
          })),
          dispatching,
          refused,
          textsWhileArchived,
          restored,
          resumed,
        },
        {
          response: archived,
          cron: [{ generation: 2, nextRunAt: '2030-01-02T12:00:00.000Z' }],
          dispatching: undefined,
          refused: `chat "${sessionId}" is archived`,
          textsWhileArchived: ['create cron', 'hold'],
          restored: 200,
          resumed: 'completed',
        },
      );
    });
  }),
);
