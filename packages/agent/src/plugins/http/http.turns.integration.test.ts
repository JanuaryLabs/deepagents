import { PGlite } from '@electric-sql/pglite';
import type { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import { MockLanguageModelV4 } from 'ai/test';
import { Hono } from 'hono';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PgBoss, fromPglite } from 'pg-boss';
import { z } from 'zod';

import {
  type AgentDeclaration,
  AgentRuntime,
  PgBossTurnQueue,
  defineAgent,
  defineSandbox,
  defineStack,
} from '@deepagents/agent';
import { type HttpEnv, http } from '@deepagents/agent/http';
import { SqliteContextStore, SqliteStreamStore } from '@deepagents/context';
import { VirtualSandboxEnvironment } from '@deepagents/sandbox/virtual';
import { SqliteMailboxStore } from '@deepagents/team';

import {
  ControlledAgentStorage,
  type ControlledAgentStorageParts,
} from '../../testing/controlled-agent-storage.fixture.ts';
import {
  textResult,
  toolCallResult,
} from '../../testing/stream-results.fixture.ts';
import { streamsFor } from '../../testing/streams-for.fixture.ts';

/** A database in memory that stores `declaration`, applied as a host applies it before a store opens. */
function installed(declaration: SqliteDeclaration): DatabaseSync {
  const database = open(':memory:');
  declaration.apply(database, { rows: 'keep' });
  return database;
}

/** A database in memory that stores the context store's tables and search index, applied as a host applies them. */
function installedContext(): DatabaseSync {
  const database = open(':memory:');
  SqliteContextStore.declaration.apply(database, { rows: 'keep' });
  SqliteContextStore.searchDeclaration.apply(database, { rows: 'replace' });
  return database;
}

const MOUNT = '/zukhruf/v1';

const acceptedBodySchema = z.looseObject({ turnId: z.string() });
const turnStatusSchema = z.looseObject({
  sessionId: z.string(),
  turnId: z.string(),
  status: z.string(),
});
const historySchema = z.array(
  z.looseObject({
    chatId: z.string(),
    children: z.array(
      z.looseObject({
        chatId: z.string(),
        path: z.string(),
        state: z.string(),
      }),
    ),
  }),
);
const errorBodySchema = z.looseObject({
  cause: z.looseObject({ code: z.string() }),
});

async function serve(resources: AsyncDisposableStack) {
  return serveAgent(resources, 'turns', await storageParts(resources));
}

async function storageParts(
  resources: AsyncDisposableStack,
): Promise<ControlledAgentStorageParts> {
  const database = resources.use(new PGlite());
  const boss = resources.adopt(
    new PgBoss({ db: fromPglite(database), backend: 'pglite' }),
    (value) => value.stop({ graceful: false }),
  );
  boss.on('error', () => {});
  await boss.start();
  const queue = await PgBossTurnQueue.create(boss, {
    pollingIntervalSeconds: 0.5,
    schema: 'pgboss',
  });
  const streamStore = new SqliteStreamStore(
    resources.use(installed(SqliteStreamStore.declaration)),
  );
  return {
    store: new SqliteContextStore(resources.use(installedContext())),
    streams: streamsFor(streamStore),
    queue,
    mailboxStore: new SqliteMailboxStore(
      resources.use(installed(SqliteMailboxStore.declaration)),
    ),
  };
}

const sandbox = defineSandbox(new VirtualSandboxEnvironment());

async function serveAgent(
  resources: AsyncDisposableStack,
  name: string,
  parts: ControlledAgentStorageParts,
  agent: Pick<AgentDeclaration, 'model' | 'subagents'> = {
    model: new MockLanguageModelV4({
      doStream: async () => textResult('done'),
    }),
  },
) {
  const runtime = resources.use(
    await new AgentRuntime(
      defineAgent({ name, instructions: [], sandbox, ...agent }),
    ).initialize(
      defineStack(async () => ({
        storage: new ControlledAgentStorage(parts),
        clock: globalThis,
      })),
    ),
  );
  const app = new Hono<HttpEnv>();
  app.use(`${MOUNT}/*`, (context, next) => {
    context.set('userId', context.req.header('x-user-id') ?? 'user-1');
    return next();
  });
  app.route(MOUNT, http(runtime));
  return { app, runtime };
}

/** One session of `app`, over the HTTP routes. */
class HttpSession {
  readonly #app: Hono<HttpEnv>;
  readonly #id: string;

  constructor(app: Hono<HttpEnv>, id: string) {
    this.#app = app;
    this.#id = id;
  }

  post(
    message: { id: string; role: 'user' | 'assistant' },
    trigger: 'submit-message' | 'regenerate-message' = 'submit-message',
  ) {
    return this.#app.request(`${MOUNT}/session/${this.#id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: this.#id,
        message: { ...message, parts: [{ type: 'text', text: 'Hello' }] },
        trigger,
      }),
    });
  }

  async startTurn() {
    const response = await this.post({
      id: `message-${randomUUID()}`,
      role: 'user',
    });
    assert.equal(response.status, 202);
    return acceptedBodySchema.parse(await response.json()).turnId;
  }

  async turnStatus(turnId: string) {
    const response = await this.#app.request(
      `${MOUNT}/session/${this.#id}/turn/${turnId}`,
    );
    return turnStatusSchema.parse(await response.json()).status;
  }

  async completedTurn(signal: AbortSignal) {
    const turnId = await this.startTurn();
    await waitFor(
      async () => assert.equal(await this.turnStatus(turnId), 'completed'),
      { signal },
    );
    return turnId;
  }
}

test('GET /session/:sessionId/turn/:turnId reports the outcome of the turn POST /session returned', async (t) => {
  await using resources = new AsyncDisposableStack();
  const { app, runtime } = await serve(resources);
  resources.use(await runtime.work());
  const sessionId = randomUUID();

  const turnId = await new HttpSession(app, sessionId).startTurn();
  const accepted = await app.request(
    `${MOUNT}/session/${sessionId}/turn/${turnId}`,
  );
  assert.equal(accepted.status, 200);
  const outcome = await waitFor(
    async () => {
      const response = await app.request(
        `${MOUNT}/session/${sessionId}/turn/${turnId}`,
      );
      assert.equal(response.status, 200);
      const body = turnStatusSchema.parse(await response.json());
      assert.equal(body.status, 'completed');
      return body;
    },
    { signal: t.signal },
  );

  assert.deepStrictEqual(
    {
      sessionId: outcome.sessionId,
      turnId: outcome.turnId,
      status: outcome.status,
    },
    { sessionId, turnId, status: 'completed' },
  );
});

test('POST /session/:sessionId/turn/:turnId/cancel cancels only the turn POST /session returned', async () => {
  await using resources = new AsyncDisposableStack();
  const { app } = await serve(resources);
  const sessionId = randomUUID();
  const session = new HttpSession(app, sessionId);
  const olderTurn = await session.startTurn();
  const cancelledTurn = await session.startTurn();
  const newerTurn = await session.startTurn();

  const cancelled = await app.request(
    `${MOUNT}/session/${sessionId}/turn/${cancelledTurn}/cancel`,
    { method: 'POST' },
  );

  assert.deepStrictEqual(
    {
      cancel: cancelled.status,
      olderTurn: await session.turnStatus(olderTurn),
      cancelledTurn: await session.turnStatus(cancelledTurn),
      newerTurn: await session.turnStatus(newerTurn),
    },
    {
      cancel: 204,
      olderTurn: 'queued',
      cancelledTurn: 'cancelled',
      newerTurn: 'queued',
    },
  );
});

test('GET /session/:sessionId/turn/:turnId answers 404 for a turn of another session', async () => {
  await using resources = new AsyncDisposableStack();
  const { app } = await serve(resources);
  const sessionId = randomUUID();
  const otherSessionId = randomUUID();
  await new HttpSession(app, sessionId).startTurn();
  const otherTurn = await new HttpSession(app, otherSessionId).startTurn();

  const response = await app.request(
    `${MOUNT}/session/${sessionId}/turn/${otherTurn}`,
  );

  assert.equal(response.status, 404);
  assert.deepStrictEqual(await response.json(), {
    error: 'Session turn not found',
    cause: {
      code: 'zukhruf/session-turn-not-found',
      detail: `Turn ${otherTurn} does not exist in session ${sessionId}`,
    },
  });
});

test('POST /session/:sessionId/turn/:turnId/cancel answers 404 for a turn of another session and leaves that turn queued', async () => {
  await using resources = new AsyncDisposableStack();
  const { app } = await serve(resources);
  const sessionId = randomUUID();
  const otherSessionId = randomUUID();
  const otherSession = new HttpSession(app, otherSessionId);
  await new HttpSession(app, sessionId).startTurn();
  const otherTurn = await otherSession.startTurn();

  const response = await app.request(
    `${MOUNT}/session/${sessionId}/turn/${otherTurn}/cancel`,
    { method: 'POST' },
  );

  assert.equal(response.status, 404);
  assert.deepStrictEqual(await response.json(), {
    error: 'Session turn not found',
    cause: {
      code: 'zukhruf/session-turn-not-found',
      detail: `Turn ${otherTurn} does not exist in session ${sessionId}`,
    },
  });
  assert.equal(await otherSession.turnStatus(otherTurn), 'queued');
});

test('POST /session answers 409 for an approval continuation of a turn that is no longer the latest, and runs nothing', async (t) => {
  await using resources = new AsyncDisposableStack();
  const { app, runtime } = await serve(resources);
  resources.use(await runtime.work());
  const sessionId = randomUUID();
  const session = new HttpSession(app, sessionId);
  const staleTurn = await session.completedTurn(t.signal);
  await session.completedTurn(t.signal);

  const response = await session.post({
    id: staleTurn,
    role: 'assistant',
  });

  assert.equal(response.status, 409);
  assert.deepStrictEqual(await response.json(), {
    error: 'Session turn is stale',
    cause: {
      code: 'zukhruf/session-turn-stale',
      detail: `Turn ${staleTurn} is not the latest turn of session ${sessionId}`,
    },
  });
  assert.equal(await session.turnStatus(staleTurn), 'completed');
});

test('POST /session answers 404 when asked to regenerate a message that never ran', async () => {
  await using resources = new AsyncDisposableStack();
  const { app } = await serve(resources);
  const sessionId = randomUUID();
  const session = new HttpSession(app, sessionId);
  await session.startTurn();

  const response = await session.post(
    { id: `message-${randomUUID()}`, role: 'user' },
    'regenerate-message',
  );

  assert.equal(response.status, 404);
  const body = z
    .object({
      error: z.string(),
      cause: z.object({ code: z.string(), detail: z.string() }),
    })
    .parse(await response.json());
  assert.deepStrictEqual(
    {
      error: body.error,
      code: body.cause.code,
      detailNamesOnlyThisSession: new RegExp(
        `^Turn zukhruf-turn:\\S+ does not exist in session ${sessionId}$`,
      ).test(body.cause.detail),
    },
    {
      error: 'Session turn not found',
      code: 'zukhruf/session-turn-not-found',
      detailNamesOnlyThisSession: true,
    },
  );
});

test('the turn routes answer 400 for an id that is not a turn id, one defect at a time', async () => {
  await using resources = new AsyncDisposableStack();
  const { app } = await serve(resources);
  const sessionId = randomUUID();
  const turnId = await new HttpSession(app, sessionId).startTurn();
  const [, scope, turn] = turnId.split(':');
  const nearMisses = [
    turn,
    `zukhruf-turn:${scope}`,
    `zukhruf-turn:${scope}:${turn}:extra`,
    `zukhruf-turn:not-a-uuid:${turn}`,
    `zukhruf-turn:${scope}:not-a-uuid`,
    `wrong-prefix:${scope}:${turn}`,
  ];

  const ask = async (path: string, init?: RequestInit) =>
    app.request(`${MOUNT}/session/${sessionId}/turn/${path}`, init);
  const answers = await Promise.all(
    nearMisses.flatMap((id) => [
      ask(id),
      ask(`${id}/cancel`, { method: 'POST' }),
    ]),
  );

  assert.deepStrictEqual(
    await Promise.all(
      answers.map(async (response) => ({
        status: response.status,
        code: errorBodySchema.parse(await response.json()).cause.code,
      })),
    ),
    answers.map(() => ({ status: 400, code: 'api/validation-failed' })),
  );
});

test('the session routes answer 404 for a chat another agent runtime created on the same storage, as they do for another user', async () => {
  await using resources = new AsyncDisposableStack();
  const parts = await storageParts(resources);
  const owner = await serveAgent(resources, 'owner', parts);
  const other = await serveAgent(resources, 'other', parts);
  const sessionId = randomUUID();
  const turnId = await new HttpSession(owner.app, sessionId).startTurn();
  const routes = [
    `${MOUNT}/session/${sessionId}`,
    `${MOUNT}/session/${sessionId}/turn/${turnId}`,
  ];
  const answer = async (app: Hono<HttpEnv>, path: string, userId: string) => {
    const response = await app.request(path, {
      headers: { 'x-user-id': userId },
    });
    return { status: response.status, body: await response.json() };
  };
  const notFound = {
    status: 404,
    body: {
      error: 'Session not found',
      cause: {
        code: 'zukhruf/session-not-found',
        detail: `Session ${sessionId} does not exist`,
      },
    },
  };

  const answers = await Promise.all(
    routes.map(async (path) => ({
      otherRuntime: await answer(other.app, path, 'user-1'),
      otherUser: await answer(owner.app, path, 'user-2'),
      owner: (await answer(owner.app, path, 'user-1')).status,
    })),
  );

  assert.deepStrictEqual(
    answers,
    routes.map(() => ({
      otherRuntime: notFound,
      otherUser: notFound,
      owner: 200,
    })),
  );
});

test('POST /session for a chat another agent runtime created on the same storage answers 404 as it does for another user, and leaves that chat to its owner', async () => {
  await using resources = new AsyncDisposableStack();
  const parts = await storageParts(resources);
  const owner = await serveAgent(resources, 'owner', parts);
  const other = await serveAgent(resources, 'other', parts);
  const sessionId = randomUUID();
  await new HttpSession(owner.app, sessionId).startTurn();
  const read = async (app: Hono<HttpEnv>, path: string) => {
    const response = await app.request(`${MOUNT}${path}`);
    return { status: response.status, body: await response.json() };
  };
  const ownerView = async () => ({
    session: await read(owner.app, `/session/${sessionId}`),
    history: await read(owner.app, '/history'),
  });
  const post = async (app: Hono<HttpEnv>, userId: string) => {
    const response = await app.request(`${MOUNT}/session/${sessionId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user-id': userId },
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
    return { status: response.status, body: await response.json() };
  };
  const before = await ownerView();

  const otherRuntime = await post(other.app, 'user-1');
  const otherUser = await post(owner.app, 'user-2');

  assert.deepStrictEqual(
    {
      otherRuntime,
      ownerView: await ownerView(),
      otherSession: (await read(other.app, `/session/${sessionId}`)).status,
      otherHistory: (await read(other.app, '/history')).body,
    },
    {
      otherRuntime: otherUser,
      ownerView: before,
      otherSession: 404,
      otherHistory: [],
    },
  );
  assert.equal(otherUser.status, 404);
});

test('POST /session for a sub-agent chat of another agent runtime on the same storage answers 404 as it does for another user, and leaves that sub-agent to its owner', async (t) => {
  await using resources = new AsyncDisposableStack();
  const parts = await storageParts(resources);
  let spawned = false;
  const owner = await serveAgent(resources, 'owner', parts, {
    model: new MockLanguageModelV4({
      doStream: async () => {
        if (spawned) return textResult('done');
        spawned = true;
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
      },
    }),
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
  });
  const other = await serveAgent(resources, 'other', parts);
  resources.use(await owner.runtime.work());
  const rootId = randomUUID();
  await new HttpSession(owner.app, rootId).completedTurn(t.signal);
  const worker = async () => {
    const history = historySchema.parse(
      await (await owner.app.request(`${MOUNT}/history`)).json(),
    );
    const found = history
      .find(({ chatId }) => chatId === rootId)
      ?.children.find(({ path }) => path === '/root/worker');
    assert.ok(found, 'no child at /root/worker');
    return found;
  };
  await waitFor(async () => assert.equal((await worker()).state, 'completed'), {
    signal: t.signal,
  });
  const { chatId } = await worker();
  const ownerView = async () => ({
    worker: await worker(),
    messages: await owner.runtime
      .observe({ chatId, userId: 'user-1' })
      .engine.getMessages(),
  });
  const post = async (app: Hono<HttpEnv>, userId: string) => {
    const response = await app.request(`${MOUNT}/session/${chatId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user-id': userId },
      body: JSON.stringify({
        sessionId: chatId,
        message: {
          id: `message-${randomUUID()}`,
          role: 'user',
          parts: [{ type: 'text', text: 'Hello' }],
        },
        trigger: 'submit-message',
      }),
    });
    return { status: response.status, body: await response.json() };
  };
  const before = await ownerView();

  const otherRuntime = await post(other.app, 'user-1');
  const otherUser = await post(owner.app, 'user-2');

  assert.deepStrictEqual(
    { otherRuntime, ownerView: await ownerView() },
    { otherRuntime: otherUser, ownerView: before },
  );
  assert.equal(otherUser.status, 404);
});
