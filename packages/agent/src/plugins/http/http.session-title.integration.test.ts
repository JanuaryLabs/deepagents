import { PGlite } from '@electric-sql/pglite';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import type { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import { MockLanguageModelV4 } from 'ai/test';
import { Hono } from 'hono';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { PgBoss, fromPglite } from 'pg-boss';
import { z } from 'zod';

import {
  AgentRuntime,
  PgBossTurnQueue,
  defineAgent,
  defineStack,
} from '@deepagents/agent';
import { type HttpEnv, http } from '@deepagents/agent/http';
import {
  type ContextStore,
  InMemoryContextStore,
  StreamStore,
} from '@deepagents/context';
import { SqliteMailboxStore } from '@deepagents/team';

import { buildSandbox } from '../../testing/build-sandbox.fixture.ts';
import { ControlledAgentStorage } from '../../testing/controlled-agent-storage.fixture.ts';
import { ownerEvents } from '../../testing/owner-events.fixture.ts';
import {
  textResult,
  toolCallResult,
} from '../../testing/stream-results.fixture.ts';
import { streamsFor } from '../../testing/streams-for.fixture.ts';
import { usage } from '../../testing/usage.fixture.ts';

/** A database in memory that stores `declaration`, applied as a host applies it before a store opens. */
function installed(declaration: SqliteDeclaration): DatabaseSync {
  const database = open(':memory:');
  declaration.apply(database, { rows: 'keep' });
  return database;
}

const MOUNT = '/zukhruf/v1';

const acceptedBodySchema = z.looseObject({ turnId: z.string() });
const historySchema = z.array(
  z.looseObject({
    chatId: z.string(),
    title: z.string().optional(),
    preview: z.string().optional(),
  }),
);
const errorBodySchema = z.looseObject({
  error: z.string(),
  cause: z.looseObject({ code: z.string() }),
});

/** The test's stack over `store`, a fresh one unless the test reads it. */
function stack(store: ContextStore = new InMemoryContextStore()) {
  return defineStack(async (resources) => {
    const database = resources.use(new PGlite());
    const boss = resources.adopt(
      new PgBoss({ db: fromPglite(database), backend: 'pglite' }),
      (boss) => boss.stop({ graceful: false }),
    );
    boss.on('error', (error) => {
      throw error;
    });
    await boss.start();
    return {
      storage: new ControlledAgentStorage({
        queue: await PgBossTurnQueue.create(boss, {
          pollingIntervalSeconds: 0.5,
          schema: 'pgboss',
        }),
        store,
        streams: streamsFor(
          new StreamStore(new SqliteDatabase(resources.use(open(':memory:')))),
        ),
        mailboxStore: new SqliteMailboxStore(
          resources.use(installed(SqliteMailboxStore.declaration)),
        ),
      }),
      clock: globalThis,
    };
  });
}

function setTitle(
  app: Hono<HttpEnv>,
  sessionId: string,
  body: unknown,
  userId = 'user-1',
) {
  return app.request(`${MOUNT}/session/${sessionId}/title`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-user-id': userId },
    body: JSON.stringify(body),
  });
}

async function titles(app: Hono<HttpEnv>, userId = 'user-1') {
  const response = await app.request(`${MOUNT}/history`, {
    headers: { 'x-user-id': userId },
  });
  assert.equal(response.status, 200);
  return historySchema
    .parse(await response.json())
    .map(({ chatId, title }) => ({ chatId, title }));
}

async function errorCode(response: Response) {
  return {
    status: response.status,
    code: errorBodySchema.parse(await response.json()).cause.code,
  };
}

function clerk() {
  return new AgentRuntime(
    defineAgent({
      name: 'clerk',
      model: new MockLanguageModelV4({
        doStream: async () => textResult('Done.'),
      }),
      sandbox: buildSandbox(),
      instructions: [],
    }),
  );
}

function titleResult(title: string) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ title }) }],
    finishReason: { unified: 'stop' as const, raw: '' },
    usage,
    warnings: [],
  };
}

function titledClerk(titleModel: MockLanguageModelV4) {
  return new AgentRuntime(
    defineAgent({
      name: 'clerk',
      model: new MockLanguageModelV4({
        doStream: async () => textResult('Done.'),
      }),
      sandbox: buildSandbox(),
      instructions: [],
      title: { model: titleModel },
    }),
  );
}

/** http(host) behind the x-user-id header, user-1 when it is absent. */
function serve(host: Parameters<typeof http>[0]) {
  const app = new Hono<HttpEnv>();
  app.use(`${MOUNT}/*`, (context, next) => {
    context.set('userId', context.req.header('x-user-id') ?? 'user-1');
    return next();
  });
  app.route(MOUNT, http(host));
  return app;
}

/** Admits the session's first message; no worker runs it. */
async function startSession(
  app: Hono<HttpEnv>,
  sessionId: string,
  userId = 'user-1',
) {
  const response = await app.request(`${MOUNT}/session/${sessionId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-user-id': userId },
    body: JSON.stringify({
      sessionId,
      message: {
        id: `message-${randomUUID()}`,
        role: 'user',
        parts: [{ type: 'text', text: 'Renew my passport' }],
      },
      trigger: 'submit-message',
    }),
  });
  assert.equal(response.status, 202);
}

/** The next owner event that carries a title. */
async function nextTitle(
  events: AsyncGenerator<Record<string, unknown>, undefined>,
) {
  for (;;) {
    const { value, done } = await events.next();
    assert.ok(!done);
    if (value.title !== undefined) return value;
  }
}

function titled(id: string, title: string) {
  return { type: 'change', resource: 'conversation', id, title };
}

test('POST /session/:sessionId/title renames the session with 204 for its owner, answers 400 for an empty title, 404 for another user or an unknown session, and 405 for other methods', async (t) => {
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clerk',
      model: new MockLanguageModelV4({
        doStream: async () => textResult('Done.'),
      }),
      sandbox: buildSandbox(),
      instructions: [],
    }),
  );
  await using host = await runtime.initialize(stack());
  await host.work();
  const app = new Hono<HttpEnv>();
  app.use(`${MOUNT}/*`, (context, next) => {
    context.set('userId', context.req.header('x-user-id') ?? 'user-1');
    return next();
  });
  app.route(MOUNT, http(host));
  const sessionId = randomUUID();
  const started = await app.request(`${MOUNT}/session/${sessionId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      message: {
        id: `message-${randomUUID()}`,
        role: 'user',
        parts: [{ type: 'text', text: 'Renew my passport' }],
      },
      trigger: 'submit-message',
    }),
  });
  assert.equal(started.status, 202);
  const { turnId } = acceptedBodySchema.parse(await started.json());
  await waitFor(
    async () =>
      assert.equal(
        (
          await host
            .observe({ chatId: sessionId, userId: 'user-1' })
            .status(turnId)
        )?.status,
        'completed',
      ),
    { interval: 50, signal: t.signal },
  );

  const renamed = await setTitle(app, sessionId, { title: '  Trip to Amman ' });
  assert.equal(renamed.status, 204);
  assert.equal(renamed.headers.get('cache-control'), 'no-store');
  assert.equal(await renamed.text(), '');

  assert.deepStrictEqual(
    await errorCode(await setTitle(app, sessionId, { title: '   ' })),
    { status: 400, code: 'zukhruf/session-title-empty' },
  );
  assert.equal((await setTitle(app, sessionId, {})).status, 400);
  assert.deepStrictEqual(
    await errorCode(
      await setTitle(app, sessionId, { title: 'Mine' }, 'intruder'),
    ),
    { status: 404, code: 'zukhruf/session-not-found' },
  );
  assert.deepStrictEqual(
    await errorCode(await setTitle(app, randomUUID(), { title: 'Mine' })),
    { status: 404, code: 'zukhruf/session-not-found' },
  );
  const wrongMethod = await app.request(`${MOUNT}/session/${sessionId}/title`);
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');

  assert.deepStrictEqual(await titles(app), [
    { chatId: sessionId, title: 'Trip to Amman' },
  ]);
});

test('GET /history lists a session with its preview as soon as POST /session/:sessionId admits its first message, before any worker runs', async () => {
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clerk',
      model: new MockLanguageModelV4({
        doStream: async () => textResult('Done.'),
      }),
      sandbox: buildSandbox(),
      instructions: [],
    }),
  );
  await using host = await runtime.initialize(stack());
  const app = new Hono<HttpEnv>();
  app.use(`${MOUNT}/*`, (context, next) => {
    context.set('userId', 'user-1');
    return next();
  });
  app.route(MOUNT, http(host));
  const sessionId = randomUUID();

  const started = await app.request(`${MOUNT}/session/${sessionId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      message: {
        id: `message-${randomUUID()}`,
        role: 'user',
        parts: [{ type: 'text', text: '[Image #1] What does this show?' }],
        metadata: {
          uploads: [
            {
              path: `/workspace/uploads/user-1/${sessionId}/a`,
              name: 'lab.png',
              mediaType: 'image/png',
              size: 1024,
            },
          ],
        },
      },
      trigger: 'submit-message',
    }),
  });
  assert.equal(started.status, 202);
  acceptedBodySchema.parse(await started.json());

  const response = await app.request(`${MOUNT}/history`);
  assert.equal(response.status, 200);
  assert.deepStrictEqual(
    historySchema
      .parse(await response.json())
      .map(({ chatId, title, preview }) => ({ chatId, title, preview })),
    [{ chatId: sessionId, title: undefined, preview: 'What does this show?' }],
  );
});

test('GET /events tells the owner of each POST /session/:sessionId/title with one change that carries the trimmed title and nothing else', async (t) => {
  await using host = await clerk().initialize(stack());
  const app = serve(host);
  const sessionId = randomUUID();
  await startSession(app, sessionId);
  // The stream ends when the test ends.
  const events = ownerEvents(
    await app.request(`${MOUNT}/events`, { signal: t.signal }),
  );
  const ready = (await events.next()).value;

  const first = (await setTitle(app, sessionId, { title: '  Trip to Amman ' }))
    .status;
  const firstEvent = await nextTitle(events);
  const second = (await setTitle(app, sessionId, { title: 'Amman, May' }))
    .status;
  const secondEvent = await nextTitle(events);

  assert.deepStrictEqual(
    { ready, first, firstEvent, second, secondEvent },
    {
      ready: { type: 'ready' },
      first: 204,
      firstEvent: titled(sessionId, 'Trip to Amman'),
      second: 204,
      secondEvent: titled(sessionId, 'Amman, May'),
    },
  );
});

test('GET /events tells the owner of every rename, a rename to the title the session already has included', async (t) => {
  await using host = await clerk().initialize(stack());
  const app = serve(host);
  const sessionId = randomUUID();
  await startSession(app, sessionId);
  // The stream ends when the test ends.
  const events = ownerEvents(
    await app.request(`${MOUNT}/events`, { signal: t.signal }),
  );
  const ready = (await events.next()).value;

  const first = (await setTitle(app, sessionId, { title: 'Trip to Amman' }))
    .status;
  const firstEvent = await nextTitle(events);
  const second = (await setTitle(app, sessionId, { title: ' Trip to Amman' }))
    .status;
  const secondEvent = await nextTitle(events);

  assert.deepStrictEqual(
    { ready, first, firstEvent, second, secondEvent },
    {
      ready: { type: 'ready' },
      first: 204,
      firstEvent: titled(sessionId, 'Trip to Amman'),
      second: 204,
      secondEvent: titled(sessionId, 'Trip to Amman'),
    },
  );
});

test("GET /events tells another user nothing of the owner's rename", async (t) => {
  await using host = await clerk().initialize(stack());
  const app = serve(host);
  const owned = randomUUID();
  const theirs = randomUUID();
  await startSession(app, owned);
  await startSession(app, theirs, 'user-2');
  // The stream ends when the test ends.
  const events = ownerEvents(
    await app.request(`${MOUNT}/events`, {
      headers: { 'x-user-id': 'user-2' },
      signal: t.signal,
    }),
  );
  const ready = (await events.next()).value;

  const ownerRenamed = (await setTitle(app, owned, { title: 'Trip to Amman' }))
    .status;
  const otherRenamed = (
    await setTitle(app, theirs, { title: 'Tax return' }, 'user-2')
  ).status;
  const event = await nextTitle(events);

  assert.deepStrictEqual(
    { ready, ownerRenamed, otherRenamed, event },
    {
      ready: { type: 'ready' },
      ownerRenamed: 204,
      otherRenamed: 204,
      event: titled(theirs, 'Tax return'),
    },
  );
});

test("GET /events never carries a sub-agent chat's title, while the root's rename still arrives", async (t) => {
  const store = new InMemoryContextStore();
  const sandbox = buildSandbox();
  const rootModel: MockLanguageModelV4 = new MockLanguageModelV4({
    doStream: async () =>
      rootModel.doStreamCalls.length === 1
        ? toolCallResult({
            toolCallId: 'spawn-1',
            toolName: 'spawn_agent',
            input: JSON.stringify({
              agent_type: 'worker',
              task_name: 'lookup',
              message: 'Find the renewal fee',
              fork_turns: 'none',
            }),
          })
        : textResult('Spawned.'),
  });
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clerk',
      model: rootModel,
      sandbox,
      instructions: [],
      subagents: [
        defineAgent({
          name: 'worker',
          model: new MockLanguageModelV4({
            doStream: async () => textResult('Done.'),
          }),
          sandbox,
          instructions: [],
        }),
      ],
    }),
  );
  await using host = await runtime.initialize(stack(store));
  await host.work();
  const app = serve(host);
  const sessionId = randomUUID();
  await startSession(app, sessionId);
  const childId = await waitFor(
    async () => {
      const response = await app.request(`${MOUNT}/history`);
      const session = z
        .array(
          z.looseObject({
            children: z.array(
              z.looseObject({ chatId: z.string(), state: z.string() }),
            ),
          }),
        )
        .parse(await response.json())
        .at(0);
      assert.deepStrictEqual(
        session?.children.map(({ state }) => state),
        ['completed'],
      );
      return session.children[0].chatId;
    },
    { interval: 50, signal: t.signal },
  );
  // No public surface renames a sub-agent's chat, so the test writes its title.
  await store.updateChat(childId, () => ({ title: 'Renewal fee' }));
  // The stream ends when the test ends.
  const events = ownerEvents(
    await app.request(`${MOUNT}/events`, { signal: t.signal }),
  );
  const ready = (await events.next()).value;

  // Archiving publishes the root, then its sub-agent's chat.
  const archived = (
    await app.request(`${MOUNT}/session/${sessionId}/archive`, {
      method: 'POST',
    })
  ).status;
  const renamed = (await setTitle(app, sessionId, { title: 'Trip to Amman' }))
    .status;
  const seen: Record<string, unknown>[] = [];
  for await (const event of events) {
    seen.push(event);
    if (event.title === 'Trip to Amman') break;
  }
  assert.equal(
    seen.at(-1)?.title,
    'Trip to Amman',
    'the stream ended before the rename',
  );

  assert.deepStrictEqual(
    {
      ready,
      archived,
      renamed,
      childEvents: seen
        .filter(({ id }) => id === childId)
        .map(({ title, lifecycle }) => ({ title, lifecycle })),
      rename: seen.at(-1),
    },
    {
      ready: { type: 'ready' },
      archived: 204,
      renamed: 204,
      childEvents: [{ title: undefined, lifecycle: 'archived' }],
      rename: titled(sessionId, 'Trip to Amman'),
    },
  );
});

test('a title generated after the turn ended is announced on GET /events as a conversation change and listed by GET /history', async (t) => {
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  const titleModel = new MockLanguageModelV4({
    doGenerate: async () => {
      await release.promise;
      return titleResult('Passport renewal');
    },
  });
  await using host = await titledClerk(titleModel).initialize(stack());
  await host.work();
  const app = serve(host);
  // The stream ends when the test ends.
  const events = ownerEvents(
    await app.request(`${MOUNT}/events`, { signal: t.signal }),
  );
  const ready = (await events.next()).value;
  const sessionId = randomUUID();

  await startSession(app, sessionId);
  await waitFor(
    async () =>
      assert.equal(
        (await host.observe({ chatId: sessionId, userId: 'user-1' }).status())
          ?.status,
        'completed',
      ),
    { interval: 50, signal: t.signal },
  );
  release.resolve();
  const event = await nextTitle(events);

  assert.deepStrictEqual(
    { ready, event, listed: await titles(app) },
    {
      ready: { type: 'ready' },
      event: titled(sessionId, 'Passport renewal'),
      listed: [{ chatId: sessionId, title: 'Passport renewal' }],
    },
  );
});

test('the turn stream a client reads carries no data-chat-title part', async (t) => {
  await using host = await titledClerk(
    new MockLanguageModelV4({
      doGenerate: async () => titleResult('Passport renewal'),
    }),
  ).initialize(stack());
  await host.work();
  const app = serve(host);
  const sessionId = randomUUID();

  await startSession(app, sessionId);
  await waitFor(
    async () =>
      assert.deepStrictEqual(await titles(app), [
        { chatId: sessionId, title: 'Passport renewal' },
      ]),
    { interval: 50, signal: t.signal },
  );
  const replay = await app.request(`${MOUNT}/session/${sessionId}/stream`, {
    signal: t.signal,
  });
  const types = (await replay.text())
    .trim()
    .split('\n\n')
    .flatMap((frame) =>
      frame.startsWith('data: {')
        ? [
            z
              .looseObject({ type: z.string() })
              .parse(JSON.parse(frame.slice('data: '.length))).type,
          ]
        : [],
    );

  assert.deepStrictEqual(
    {
      answered: types.includes('text-delta'),
      titleParts: types.filter((type) => type === 'data-chat-title'),
    },
    { answered: true, titleParts: [] },
  );
});
