import { TemporaryFiles } from '@zukhruf/fs';
import { waitFor } from '@zukhruf/testing/async';
import {
  type UIMessage,
  type UIMessageChunk,
  isTextUIPart,
  isToolUIPart,
  parseJsonEventStream,
  readUIMessageStream,
  uiMessageChunkSchema,
} from 'ai';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type pg from 'pg';
import { z } from 'zod';

import { PostgresContextStore } from '@deepagents/context';
import { buildEveApp, worldDatabase } from '@deepagents/eve-testing';
import type { SessionMirror } from '@deepagents/eve/mirror';
import {
  AgentThread,
  type ConversationId,
  ZUKHRUF_SESSION_ID_HEADER,
  ZUKHRUF_TURN_ID_HEADER,
} from '@deepagents/sessions';

import {
  auth,
  credentials,
  facts,
  fixture,
  parsePrompts,
  settled,
  worldEnv,
} from '../src/testing/eve-app.fixture.ts';
import {
  eveClient,
  mirrorPool,
  openMirror,
} from '../src/testing/mirror-host.fixture.ts';

/** The answer the fixture's model streams for "markdown", in five deltas. */
const markdown = 'Here is **bold** and a [link](https://example.com/docs).';

/** The basic credentials of a person the channel admits, as `httpBasic` names them. */
function basic(user: 'grace' | 'mallory') {
  return `Basic ${Buffer.from(`${user}:${credentials.password}`).toString('base64')}`;
}

/**
 * A real eve app on the Postgres world with the deepagents channel, the
 * regenerate strategy, a just-bash sandbox and the mirror's leader in the eve
 * process. Disposal stops the app and drops its database.
 */
async function served(signal: AbortSignal) {
  const resources = new AsyncDisposableStack();
  try {
    const prompts = resources.use(
      await new TemporaryFiles().directory('eve-prompts-'),
    );
    const promptsFile = join(prompts.path, 'prompts.jsonl');
    await writeFile(promptsFile, '');
    const database = resources.use(await worldDatabase(signal));
    const pool = resources.use(await mirrorPool(database.connectionString));
    // channel-fixture's lock has its sequence here, apart from the mirror
    // leader's in `public`, so only a session lock mints from it.
    await pool.query('CREATE SCHEMA channel_lock');
    const env = {
      ...worldEnv(database.connectionString, {}),
      TEST_PROMPTS_FILE: promptsFile,
    };
    const app = resources.use(
      await buildEveApp(
        fixture(
          'regenerate-fixture',
          'channel-fixture',
          'mirror-leader-fixture',
        ),
        {
          env,
          // eve opens only a sandbox its build prepared: the approval tool's just-bash one.
          skipSandboxPrewarm: false,
          signal,
        },
      ),
    );
    const eve = resources.use(await app.serve(env, signal));
    const client = eveClient(eve.origin);
    const mirror = resources.use(await openMirror(pool, client));
    const moved = resources.move();
    return {
      origin: eve.origin,
      eve,
      client,
      pool,
      mirror,
      /** Starts the built app again on the same port, for a test that killed `eve`. */
      restart: () =>
        app
          .command(eve.port, env)
          .start({ ready: { line: /Listening on/ }, signal }),
      /** The last user text of every prompt the model read, in order. */
      async asked(): Promise<string[]> {
        return parsePrompts(await readFile(promptsFile, 'utf8'))
          .map((prompt) =>
            prompt
              .filter((message) => message.role === 'user')
              .map((message) =>
                message.content
                  .flatMap((part) => (part.type === 'text' ? [part.text] : []))
                  .join(''),
              ),
          )
          .map((texts) => texts.at(-1) ?? '');
      },
      /** Every user text of every prompt the model read. */
      async everAsked(): Promise<string[]> {
        return parsePrompts(await readFile(promptsFile, 'utf8')).flatMap(
          (prompt) =>
            prompt.flatMap((message) =>
              message.role === 'user'
                ? message.content.flatMap((part) =>
                    part.type === 'text' ? [part.text] : [],
                  )
                : [],
            ),
        );
      },
      /** The last fencing token the channel's session lock minted: one for each time a request took it. */
      async lastLockToken(): Promise<string | undefined> {
        const { rows } = await pool.query<{ last_value: string }>(
          'SELECT last_value FROM channel_lock.zukhruf_mutex_tokens',
        );
        return rows.at(0)?.last_value;
      },
      async [Symbol.asyncDispose]() {
        await moved.disposeAsync();
      },
    };
  } catch (error) {
    await resources.disposeAsync();
    throw error;
  }
}

type Served = Awaited<ReturnType<typeof served>>;

function userMessage(text: string, id: string = randomUUID()): UIMessage {
  return { id, role: 'user', parts: [{ type: 'text', text }] };
}

function post(
  origin: string,
  sessionId: string,
  message: UIMessage,
  options: {
    readonly user?: 'grace' | 'mallory';
    readonly trigger?: 'submit-message' | 'regenerate-message';
  } = {},
) {
  return fetch(`${origin}/session/${sessionId}`, {
    method: 'POST',
    headers: {
      authorization: basic(options.user ?? 'grace'),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      sessionId,
      message,
      trigger: options.trigger ?? 'submit-message',
    }),
  });
}

function get(origin: string, path: string, user: 'grace' | 'mallory') {
  return fetch(`${origin}${path}`, {
    headers: { authorization: basic(user) },
  });
}

const acceptedSchema = z.strictObject({
  ok: z.literal(true),
  sessionId: z.string(),
  turnId: z.string(),
});
const errorSchema = z.strictObject({
  error: z.string(),
  cause: z.looseObject({ code: z.string(), detail: z.string() }),
});
const turnStatusSchema = z.strictObject({
  sessionId: z.string(),
  turnId: z.string(),
  status: z.string(),
  error: z.string().optional(),
});
const readSchema = z.looseObject({
  sessionId: z.string(),
  messages: z.array(z.custom<UIMessage>()),
  turns: z.array(
    z.looseObject({
      turnId: z.string(),
      status: z.string(),
      error: z.string().optional(),
    }),
  ),
});

async function accepted(response: Response) {
  assert.equal(response.status, 202, await response.clone().text());
  const body = acceptedSchema.parse(await response.json());
  assert.equal(response.headers.get(ZUKHRUF_SESSION_ID_HEADER), body.sessionId);
  assert.equal(response.headers.get(ZUKHRUF_TURN_ID_HEADER), body.turnId);
  return body;
}

async function refused(response: Response) {
  const body = errorSchema.parse(await response.json());
  return { status: response.status, code: body.cause.code };
}

async function turnStatus(
  origin: string,
  sessionId: string,
  turnId: string,
  signal: AbortSignal,
  until: (status: string) => boolean,
) {
  return waitFor(
    async () => {
      const response = await get(
        origin,
        `/session/${sessionId}/turn/${turnId}`,
        'grace',
      );
      assert.equal(response.status, 200);
      const body = turnStatusSchema.parse(await response.json());
      assert.ok(until(body.status), body.status);
      return body;
    },
    { signal },
  );
}

/** The chunks and the message `GET …/stream` gives, read back as the AI SDK's client reads them. */
async function streamed(origin: string, sessionId: string) {
  const response = await get(origin, `/session/${sessionId}/stream`, 'grace');
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get('x-vercel-ai-ui-message-stream'), 'v1');
  assert.ok(response.body);
  const chunks: UIMessageChunk[] = [];
  const parsed = parseJsonEventStream({
    stream: response.body,
    schema: uiMessageChunkSchema,
  }).pipeThrough(
    new TransformStream({
      transform(result, controller) {
        assert.ok(result.success);
        chunks.push(result.value);
        controller.enqueue(result.value);
      },
    }),
  );
  let message: UIMessage | undefined;
  for await (const each of readUIMessageStream({ stream: parsed })) {
    message = each;
  }
  return { chunks, message };
}

function text(message: UIMessage | undefined): string {
  return (message?.parts ?? [])
    .filter(isTextUIPart)
    .map((part) => part.text)
    .join('');
}

test('POST /session/:sessionId creates, retries and continues one session as its owner; the turn, read and owner routes answer as the old engine does', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const first = userMessage('hello');

  const unauthenticated = await fetch(`${app.origin}/session/${sessionId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, message: first }),
  });
  assert.deepEqual(await refused(unauthenticated), {
    status: 401,
    code: 'api/unauthenticated',
  });

  const startedAt = performance.now();
  const created = await accepted(await post(app.origin, sessionId, first));
  t.diagnostic(
    `202 of a new session after ${Math.round(performance.now() - startedAt)} ms`,
  );
  assert.equal(created.ok, true);
  assert.equal(created.sessionId, sessionId);
  assert.match(created.turnId, /^zukhruf-turn:/);
  assert.equal(
    (
      await turnStatus(
        app.origin,
        sessionId,
        created.turnId,
        t.signal,
        (status) => status === 'completed',
      )
    ).status,
    'completed',
  );

  assert.deepEqual(
    await accepted(await post(app.origin, sessionId, first)),
    created,
  );

  const continued = await accepted(
    await post(app.origin, sessionId, userMessage('again')),
  );
  assert.notEqual(continued.turnId, created.turnId);
  await turnStatus(
    app.origin,
    sessionId,
    continued.turnId,
    t.signal,
    (status) => status === 'completed',
  );

  const read = await waitFor(
    async () => {
      const response = await get(app.origin, `/session/${sessionId}`, 'grace');
      assert.equal(response.status, 200);
      const body = readSchema.parse(await response.json());
      assert.equal(body.turns.length, 2);
      return body;
    },
    { signal: t.signal },
  );
  assert.equal(read.sessionId, sessionId);
  assert.deepEqual(
    read.turns.map((turn) => [turn.turnId, turn.status]),
    [
      [created.turnId, 'completed'],
      [continued.turnId, 'completed'],
    ],
  );
  assert.deepEqual(
    read.messages.map((message) => message.role),
    ['user', 'assistant', 'user', 'assistant'],
  );

  const info = await app.client.info();
  const store = await PostgresContextStore.open({ pool: app.pool });
  const conversation = { chatId: sessionId, userId: 'grace' };
  const thread = AgentThread.fromMetadata(
    conversation,
    (await store.getChat(sessionId))?.metadata,
  );
  assert.equal(thread?.declarationName, info.agent.name);

  const strangers = await Promise.all([
    get(app.origin, `/session/${sessionId}`, 'mallory'),
    get(app.origin, `/session/${sessionId}/stream`, 'mallory'),
    get(app.origin, `/session/${sessionId}/turn/${created.turnId}`, 'mallory'),
    fetch(`${app.origin}/session/${sessionId}/cancel`, {
      method: 'POST',
      headers: { authorization: basic('mallory') },
    }),
    fetch(`${app.origin}/session/${sessionId}/turn/${created.turnId}/cancel`, {
      method: 'POST',
      headers: { authorization: basic('mallory') },
    }),
    post(app.origin, sessionId, userMessage('mine now'), { user: 'mallory' }),
  ]);
  assert.deepEqual(
    await Promise.all(strangers.map(refused)),
    strangers.map(() => ({ status: 404, code: 'zukhruf/session-not-found' })),
  );
  assert.equal(
    (await get(app.origin, `/session/${sessionId}`, 'grace')).status,
    200,
  );
});

function request(
  origin: string,
  path: string,
  init: {
    readonly method?: string;
    readonly user?: 'grace' | 'mallory';
    readonly headers?: Record<string, string>;
    readonly body?: string;
  } = {},
) {
  return fetch(`${origin}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      ...(init.user === undefined ? {} : { authorization: basic(init.user) }),
      ...init.headers,
    },
    ...(init.body === undefined ? {} : { body: init.body }),
  });
}

test('GET /health answers without auth, GET /info describes the agent, and POST /session/:sessionId validates its public boundary before eve sees it', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();

  const health = await request(app.origin, '/health');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  const head = await request(app.origin, '/health', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');

  assert.deepEqual(await refused(await request(app.origin, '/info')), {
    status: 401,
    code: 'api/unauthenticated',
  });
  const info = await request(app.origin, '/info', { user: 'grace' });
  assert.equal(info.status, 200);
  const described = z
    .strictObject({
      root: z.string(),
      agents: z.array(
        z.strictObject({
          name: z.string(),
          model: z.strictObject({ provider: z.string(), modelId: z.string() }),
          tools: z.array(z.string()),
          subagents: z.array(z.string()),
        }),
      ),
      capabilities: z.record(z.string(), z.strictObject({ href: z.string() })),
    })
    .parse(await info.json());
  const name = (await app.client.info()).agent.name;
  assert.equal(described.root, name);
  assert.deepEqual(
    described.agents.map(({ name, model, subagents }) => ({
      name,
      model,
      subagents,
    })),
    [
      {
        name,
        model: { provider: 'test', modelId: 'test-mock' },
        subagents: [],
      },
    ],
  );
  assert.deepEqual(described.capabilities, {
    history: { href: '/history' },
    chat: { href: '/session' },
    events: { href: '/events' },
    archive: { href: '/session' },
    unarchive: { href: '/session' },
    delete: { href: '/session' },
    title: { href: '/session' },
  });
  const wrongInfoMethod = await request(app.origin, '/info', {
    method: 'PUT',
    user: 'grace',
  });
  assert.equal(wrongInfoMethod.headers.get('allow'), 'GET');
  assert.deepEqual(await refused(wrongInfoMethod), {
    status: 405,
    code: 'api/method-not-allowed',
  });

  const body = (overrides: Record<string, unknown>) =>
    JSON.stringify({
      sessionId,
      message: userMessage('hello'),
      trigger: 'submit-message',
      ...overrides,
    });
  const posted = (path: string, payload: string) =>
    request(app.origin, path, {
      method: 'POST',
      user: 'grace',
      headers: { 'content-type': 'application/json' },
      body: payload,
    });
  const answers = await Promise.all([
    posted('/session/not-a-uuid', body({ sessionId: 'not-a-uuid' })),
    posted(`/session/${sessionId}`, body({ sessionId: randomUUID() })),
    posted(
      `/session/${sessionId}`,
      body({ message: { id: 'message-1', role: 'user', parts: [] } }),
    ),
    posted(`/session/${sessionId}`, body({ input: 'legacy' })),
    posted(`/session/${sessionId}`, body({ trigger: 'regenerate-message' })),
    posted(
      `/session/${sessionId}`,
      body({
        message: {
          id: 'message-1',
          role: 'assistant',
          parts: [{ type: 'text', text: 'hi' }],
        },
      }),
    ),
    posted(
      `/session/${sessionId}`,
      body({ message: userMessage('hello', 'x'.repeat(257)) }),
    ),
    posted(`/session/${sessionId}`, '{'),
  ]);
  assert.deepEqual(await Promise.all(answers.map(refused)), [
    { status: 400, code: 'api/validation-failed' },
    { status: 400, code: 'api/validation-failed' },
    { status: 400, code: 'api/validation-failed' },
    { status: 400, code: 'api/validation-failed' },
    { status: 400, code: 'api/validation-failed' },
    { status: 400, code: 'api/validation-failed' },
    { status: 400, code: 'api/validation-failed' },
    { status: 400, code: 'api/invalid-json' },
  ]);

  const turn = randomUUID();
  const scope = randomUUID();
  const nearMisses = [
    turn,
    `zukhruf-turn:${scope}`,
    `zukhruf-turn:${scope}:${turn}:extra`,
    `zukhruf-turn:not-a-uuid:${turn}`,
    `wrong-prefix:${scope}:${turn}`,
  ];
  const turnAnswers = await Promise.all(
    nearMisses.flatMap((id) => [
      request(app.origin, `/session/${sessionId}/turn/${id}`, {
        user: 'grace',
      }),
      request(app.origin, `/session/${sessionId}/turn/${id}/cancel`, {
        method: 'POST',
        user: 'grace',
      }),
    ]),
  );
  assert.deepEqual(
    await Promise.all(turnAnswers.map(refused)),
    turnAnswers.map(() => ({ status: 400, code: 'api/validation-failed' })),
  );

  const wrongSessionMethod = await request(
    app.origin,
    `/session/${sessionId}`,
    { method: 'PUT', user: 'grace' },
  );
  assert.equal(wrongSessionMethod.headers.get('allow'), 'GET, POST, DELETE');
  assert.equal(wrongSessionMethod.status, 405);
  const unknown = await request(app.origin, `/session/${sessionId}`, {
    user: 'grace',
  });
  assert.deepEqual(await refused(unknown), {
    status: 404,
    code: 'zukhruf/session-not-found',
  });
});

test('GET /session/:sessionId/stream gives the answer with its bold and link as the AI SDK reads it, live and after the turn, and a failed turn as an error', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();

  const answered = await accepted(
    await post(app.origin, sessionId, userMessage('markdown')),
  );
  const live = await streamed(app.origin, sessionId);
  assert.equal(text(live.message), markdown);
  assert.equal(live.message?.id, answered.turnId);
  assert.equal(
    live.chunks.filter((chunk) => chunk.type === 'text-delta').length,
    5,
  );
  assert.equal(live.chunks.at(-1)?.type, 'finish');

  await turnStatus(
    app.origin,
    sessionId,
    answered.turnId,
    t.signal,
    (status) => status === 'completed',
  );
  const replayed = await streamed(app.origin, sessionId);
  assert.deepEqual(replayed.message, live.message);
  const read = readSchema.parse(
    await (await get(app.origin, `/session/${sessionId}`, 'grace')).json(),
  );
  assert.equal(text(read.messages.at(-1)), markdown);

  const failing = await accepted(
    await post(app.origin, sessionId, userMessage('fail')),
  );
  const failed = await streamed(app.origin, sessionId);
  assert.deepEqual(
    failed.chunks.slice(-2).map((chunk) => chunk.type),
    ['error', 'finish'],
  );
  const status = await turnStatus(
    app.origin,
    sessionId,
    failing.turnId,
    t.signal,
    (each) => each !== 'inProgress',
  );
  assert.deepEqual(status, {
    sessionId,
    turnId: failing.turnId,
    status: 'failed',
    error: 'model crashed',
  });
});

function cancel(origin: string, path: string, user: 'grace' | 'mallory') {
  return request(origin, path, { method: 'POST', user });
}

test('the cancel routes stop the running turn and only the named one, and a message sent behind a running turn is accepted once that turn ends', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const otherSessionId = randomUUID();
  const other = await accepted(
    await post(app.origin, otherSessionId, userMessage('hello')),
  );

  const slow = await accepted(
    await post(app.origin, sessionId, userMessage('slow')),
  );
  const sentAt = performance.now();
  const queued = await accepted(
    await post(app.origin, sessionId, userMessage('hello')),
  );
  const queuedMs = Math.round(performance.now() - sentAt);
  t.diagnostic(`202 of a message sent behind a 4 s turn: after ${queuedMs} ms`);
  assert.equal(
    (
      await turnStatus(
        app.origin,
        sessionId,
        slow.turnId,
        t.signal,
        (status) => status !== 'inProgress',
      )
    ).status,
    'completed',
  );
  await turnStatus(
    app.origin,
    sessionId,
    queued.turnId,
    t.signal,
    (status) => status === 'completed',
  );

  const named = await accepted(
    await post(app.origin, sessionId, userMessage('slow')),
  );
  assert.deepEqual(
    await refused(
      await cancel(
        app.origin,
        `/session/${sessionId}/turn/${other.turnId}/cancel`,
        'grace',
      ),
    ),
    { status: 404, code: 'zukhruf/session-turn-not-found' },
  );
  const turnCancel = await cancel(
    app.origin,
    `/session/${sessionId}/turn/${named.turnId}/cancel`,
    'grace',
  );
  assert.equal(turnCancel.status, 204);
  assert.equal(
    (
      await turnStatus(
        app.origin,
        sessionId,
        named.turnId,
        t.signal,
        (status) => status !== 'inProgress',
      )
    ).status,
    'interrupted',
  );

  const current = await accepted(
    await post(app.origin, sessionId, userMessage('slow')),
  );
  const sessionCancel = await cancel(
    app.origin,
    `/session/${sessionId}/cancel`,
    'grace',
  );
  assert.equal(sessionCancel.status, 204);
  assert.equal(
    (
      await turnStatus(
        app.origin,
        sessionId,
        current.turnId,
        t.signal,
        (status) => status !== 'inProgress',
      )
    ).status,
    'interrupted',
  );
  const wrongMethod = await request(
    app.origin,
    `/session/${sessionId}/cancel`,
    {
      user: 'grace',
    },
  );
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
  assert.equal(wrongMethod.status, 405);
});

test('a regenerate through POST /session/:sessionId answers the latest question again in the same session, and of two at once one is refused', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const asked = userMessage('hello');
  const first = await accepted(await post(app.origin, sessionId, asked));
  await turnStatus(
    app.origin,
    sessionId,
    first.turnId,
    t.signal,
    (status) => status === 'completed',
  );
  const again = userMessage('again');
  const second = await accepted(await post(app.origin, sessionId, again));
  const before = await waitFor(
    async () => {
      const read = readSchema.parse(
        await (await get(app.origin, `/session/${sessionId}`, 'grace')).json(),
      );
      assert.deepEqual(
        read.turns.map((turn) => [turn.turnId, turn.status]),
        [
          [first.turnId, 'completed'],
          [second.turnId, 'completed'],
        ],
      );
      return read;
    },
    { signal: t.signal },
  );

  const regenerated = await accepted(
    await post(app.origin, sessionId, again, { trigger: 'regenerate-message' }),
  );
  assert.equal(regenerated.sessionId, sessionId);
  assert.notEqual(regenerated.turnId, second.turnId);
  const after = await waitFor(
    async () => {
      const read = readSchema.parse(
        await (await get(app.origin, `/session/${sessionId}`, 'grace')).json(),
      );
      assert.deepEqual(
        read.turns.map((turn) => [turn.turnId, turn.status]),
        [
          [first.turnId, 'completed'],
          [regenerated.turnId, 'completed'],
        ],
      );
      return read;
    },
    { signal: t.signal },
  );
  assert.deepEqual(
    after.messages.map((message) => [message.role, text(message)]).slice(0, 3),
    before.messages.map((message) => [message.role, text(message)]).slice(0, 3),
  );
  assert.equal(after.messages.length, 4);
  assert.notEqual(text(after.messages[3]), text(before.messages[3]));

  const both = await Promise.all([
    post(app.origin, sessionId, again, { trigger: 'regenerate-message' }),
    post(app.origin, sessionId, again, { trigger: 'regenerate-message' }),
  ]);
  const statuses = both
    .map((response) => response.status)
    .toSorted((a, b) => a - b);
  assert.deepEqual(statuses, [202, 409]);
  const [winner] = both.filter((response) => response.status === 202);
  const [loser] = both.filter((response) => response.status === 409);
  assert.notStrictEqual(winner, undefined);
  assert.notStrictEqual(loser, undefined);
  assert.deepEqual(await refused(loser), {
    status: 409,
    code: 'zukhruf/session-regenerate-refused',
  });
  const last = await accepted(winner);
  const final = await waitFor(
    async () => {
      const read = readSchema.parse(
        await (await get(app.origin, `/session/${sessionId}`, 'grace')).json(),
      );
      assert.deepEqual(
        read.turns.map((turn) => [turn.turnId, turn.status]),
        [
          [first.turnId, 'completed'],
          [last.turnId, 'completed'],
        ],
      );
      return read;
    },
    { signal: t.signal },
  );
  assert.equal(final.messages.length, 4);
});

const historyItemSchema = z.looseObject({
  chatId: z.string(),
  userId: z.string(),
  title: z.string().optional(),
  preview: z.string().optional(),
  archivedAt: z.number().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  messageCount: z.number(),
  status: z.looseObject({ type: z.string() }),
  children: z.array(z.unknown()),
});

async function history(origin: string, user: 'grace' | 'mallory', query = '') {
  const response = await get(origin, `/history${query}`, user);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return z.array(historyItemSchema).parse(await response.json());
}

function sessionAction(
  origin: string,
  sessionId: string,
  action: 'archive' | 'unarchive' | 'title',
  user: 'grace' | 'mallory',
  body?: unknown,
) {
  return request(origin, `/session/${sessionId}/${action}`, {
    method: 'POST',
    user,
    ...(body === undefined
      ? {}
      : {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
  });
}

test('the session routes list, archive, unarchive, rename and delete a session for its owner only, each at the path /info advertises', async (t) => {
  await using app = await served(t.signal);
  // Arabic, a skin-tone emoji, a subdivision flag and a variation selector.
  const greeting =
    'مرحبا 👋🏽 🏴\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F} ✌️';
  const sessionId = randomUUID();
  const unknownId = randomUUID();
  const first = await accepted(
    await post(app.origin, sessionId, userMessage(greeting)),
  );
  await turnStatus(
    app.origin,
    sessionId,
    first.turnId,
    t.signal,
    (status) => status === 'completed',
  );
  const { capabilities } = z
    .looseObject({
      capabilities: z.record(z.string(), z.strictObject({ href: z.string() })),
    })
    .parse(await (await get(app.origin, '/info', 'grace')).json());
  const href = (name: string) => {
    const capability = new Map(Object.entries(capabilities)).get(name);
    assert.ok(capability, `capability "${name}" is advertised`);
    return capability.href;
  };
  assert.equal(href('history'), '/history');

  const listed = await history(app.origin, 'grace');
  assert.deepEqual(
    listed.map(({ chatId, userId, preview, status }) => ({
      chatId,
      userId,
      preview,
      status,
    })),
    [
      {
        chatId: sessionId,
        userId: 'grace',
        preview: greeting,
        status: { type: 'idle' },
      },
    ],
  );
  assert.deepEqual(await history(app.origin, 'mallory'), []);

  const archive = (id: string, user: 'grace' | 'mallory' = 'grace') =>
    request(app.origin, `${href('archive')}/${id}/archive`, {
      method: 'POST',
      user,
    });
  const unarchive = (id: string, user: 'grace' | 'mallory' = 'grace') =>
    request(app.origin, `${href('unarchive')}/${id}/unarchive`, {
      method: 'POST',
      user,
    });
  assert.deepEqual(await refused(await archive(unknownId)), {
    status: 404,
    code: 'zukhruf/session-not-found',
  });
  assert.deepEqual(await refused(await archive(sessionId, 'mallory')), {
    status: 404,
    code: 'zukhruf/session-not-found',
  });
  const archived = await archive(sessionId);
  assert.equal(archived.status, 204, await archived.clone().text());
  assert.equal(archived.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await history(app.origin, 'grace'), []);
  assert.deepEqual(await history(app.origin, 'grace', '?archived=false'), []);
  assert.deepEqual(
    (await history(app.origin, 'grace', '?archived=true')).map(
      ({ chatId, archivedAt }) => ({
        chatId,
        archived: typeof archivedAt === 'number',
      }),
    ),
    [{ chatId: sessionId, archived: true }],
  );
  assert.deepEqual(await history(app.origin, 'mallory', '?archived=true'), []);
  assert.deepEqual(
    await refused(await get(app.origin, '/history?archived=maybe', 'grace')),
    { status: 400, code: 'api/validation-failed' },
  );
  const archivedRead = await get(app.origin, `/session/${sessionId}`, 'grace');
  assert.equal(archivedRead.status, 200);
  assert.equal(
    typeof z
      .looseObject({ archivedAt: z.number() })
      .parse(await archivedRead.json()).archivedAt,
    'number',
  );
  assert.deepEqual(
    await refused(await post(app.origin, sessionId, userMessage('refused'))),
    { status: 409, code: 'zukhruf/session-archived' },
  );
  assert.deepEqual(await refused(await archive(sessionId)), {
    status: 409,
    code: 'zukhruf/session-archived',
  });
  assert.deepEqual(await refused(await unarchive(sessionId, 'mallory')), {
    status: 404,
    code: 'zukhruf/session-not-found',
  });

  const restored = await unarchive(sessionId);
  assert.equal(restored.status, 200, await restored.clone().text());
  assert.equal(restored.headers.get('cache-control'), 'no-store');
  const item = historyItemSchema.parse(await restored.json());
  assert.deepEqual(
    { ...item, createdAt: typeof item.createdAt },
    {
      chatId: sessionId,
      userId: 'grace',
      preview: greeting,
      createdAt: 'number',
      updatedAt: item.updatedAt,
      messageCount: 2,
      status: { type: 'idle' },
      children: [],
    },
  );
  assert.deepEqual(
    (await history(app.origin, 'grace')).map(({ chatId }) => chatId),
    [sessionId],
  );
  const next = await accepted(
    await post(app.origin, sessionId, userMessage('back')),
  );
  await turnStatus(
    app.origin,
    sessionId,
    next.turnId,
    t.signal,
    (status) => status === 'completed',
  );
  assert.deepEqual(await refused(await unarchive(sessionId)), {
    status: 409,
    code: 'zukhruf/session-not-archived',
  });

  const title = (id: string, body: unknown, user: 'grace' | 'mallory') =>
    request(app.origin, `${href('title')}/${id}/title`, {
      method: 'POST',
      user,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const renamed = await title(sessionId, { title: '  Renamed  ' }, 'grace');
  assert.equal(renamed.status, 204, await renamed.clone().text());
  assert.deepEqual(
    (await history(app.origin, 'grace')).map(({ title }) => title),
    ['Renamed'],
  );
  assert.deepEqual(
    await Promise.all(
      [
        await title(sessionId, { title: '   ' }, 'grace'),
        await title(sessionId, { name: 'Renamed' }, 'grace'),
        await title(sessionId, { title: 'Mine' }, 'mallory'),
        await title(unknownId, { title: 'Nobody' }, 'grace'),
      ].map(refused),
    ),
    [
      { status: 400, code: 'zukhruf/session-title-empty' },
      { status: 400, code: 'api/validation-failed' },
      { status: 404, code: 'zukhruf/session-not-found' },
      { status: 404, code: 'zukhruf/session-not-found' },
    ],
  );
  const wrongMethods = await Promise.all(
    ['archive', 'unarchive', 'title'].map((action) =>
      request(app.origin, `/session/${sessionId}/${action}`, { user: 'grace' }),
    ),
  );
  assert.deepEqual(
    await Promise.all(
      wrongMethods.map(async (wrong) => ({
        allow: wrong.headers.get('allow'),
        ...(await refused(wrong)),
      })),
    ),
    wrongMethods.map(() => ({
      allow: 'POST',
      status: 405,
      code: 'api/method-not-allowed',
    })),
  );
  const wrongHistory = await request(app.origin, '/history', {
    method: 'POST',
    user: 'grace',
  });
  assert.equal(wrongHistory.headers.get('allow'), 'GET');
  assert.equal(wrongHistory.status, 405);

  const remove = (id: string, user: 'grace' | 'mallory' = 'grace') =>
    request(app.origin, `${href('delete')}/${id}`, { method: 'DELETE', user });
  assert.deepEqual(
    await Promise.all(
      [await remove(unknownId), await remove(sessionId, 'mallory')].map(
        refused,
      ),
    ),
    [
      { status: 404, code: 'zukhruf/session-not-found' },
      { status: 404, code: 'zukhruf/session-not-found' },
    ],
  );
  assert.equal(
    (await get(app.origin, `/session/${sessionId}`, 'grace')).status,
    200,
  );
  const deleted = await remove(sessionId);
  assert.equal(deleted.status, 204, await deleted.clone().text());
  assert.deepEqual(
    await Promise.all(
      [
        await get(app.origin, `/session/${sessionId}`, 'grace'),
        await remove(sessionId),
        await post(app.origin, sessionId, userMessage('after delete')),
      ].map(refused),
    ),
    [
      { status: 404, code: 'zukhruf/session-not-found' },
      { status: 404, code: 'zukhruf/session-not-found' },
      { status: 404, code: 'zukhruf/session-not-found' },
    ],
  );
  assert.deepEqual(await history(app.origin, 'grace'), []);
  assert.deepEqual(await history(app.origin, 'grace', '?archived=true'), []);
});

const ownerEventSchema = z.looseObject({
  type: z.string(),
  resource: z.string().optional(),
  id: z.string().optional(),
  title: z.string().optional(),
  lifecycle: z.string().optional(),
  status: z.looseObject({ type: z.string() }).optional(),
});
type OwnerFeedEvent = z.infer<typeof ownerEventSchema>;

/** `GET /events` as `user` reads it, until disposal or `signal`. */
async function ownerFeed(
  origin: string,
  user: 'grace' | 'mallory',
  signal: AbortSignal,
) {
  const stop = new AbortController();
  const response = await fetch(`${origin}/events`, {
    headers: { authorization: basic(user) },
    signal: AbortSignal.any([stop.signal, signal]),
  });
  // The body never ends, so the status is the whole check.
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = parseJsonEventStream({
    stream: response.body,
    schema: ownerEventSchema,
  }).getReader();
  const events: OwnerFeedEvent[] = [];
  return {
    response,
    events,
    /** Reads on until `done` holds for the events read so far. */
    async until(done: (read: readonly OwnerFeedEvent[]) => boolean) {
      while (!done(events)) {
        const next = await reader.read();
        assert.ok(!next.done, 'the owner feed ended');
        assert.ok(next.value.success);
        events.push(next.value.value);
      }
      return events;
    },
    [Symbol.dispose]() {
      stop.abort();
    },
  };
}

/**
 * Runs `assertion` on the feed `received`; when it throws, rethrows with the
 * rows received and `userId`'s rows in the mirror's feed table, in the
 * (xid, id) order the feed reads them, in the error message, so every reporter
 * prints them (#8945).
 */
async function withFeedEvidence(
  pool: pg.Pool,
  userId: string,
  received: readonly OwnerFeedEvent[],
  assertion: (received: readonly OwnerFeedEvent[]) => void,
) {
  try {
    assertion(received);
  } catch (error) {
    const { rows } = await pool.query(
      `SELECT xid::text, id::text, event FROM public.eve_mirror_feed
        WHERE event->'conversation'->>'userId' = $1 ORDER BY xid, id`,
      [userId],
    );
    throw new Error(
      `${Error.isError(error) ? error.message : String(error)}\nreceived: ${JSON.stringify(received)}\nfeed table: ${JSON.stringify(rows)}`,
      { cause: error },
    );
  }
}

test('GET /events tells each owner, after ready, of their own sessions only: a rename, an archive, an unarchive, the turn status and a delete', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const mallorySession = randomUUID();
  const first = await accepted(
    await post(app.origin, sessionId, userMessage('hello')),
  );
  await turnStatus(
    app.origin,
    sessionId,
    first.turnId,
    t.signal,
    (status) => status === 'completed',
  );
  await accepted(
    await post(app.origin, mallorySession, userMessage('hello'), {
      user: 'mallory',
    }),
  );

  using graceFeed = await ownerFeed(app.origin, 'grace', t.signal);
  using malloryFeed = await ownerFeed(app.origin, 'mallory', t.signal);
  assert.match(
    graceFeed.response.headers.get('content-type') ?? '',
    /^text\/event-stream/,
  );
  assert.equal(graceFeed.response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await graceFeed.until((read) => read.length > 0), [
    { type: 'ready' },
  ]);
  assert.deepEqual(await malloryFeed.until((read) => read.length > 0), [
    { type: 'ready' },
  ]);

  const actions = [
    await sessionAction(app.origin, sessionId, 'title', 'grace', {
      title: '  Renamed  ',
    }),
    await sessionAction(app.origin, sessionId, 'archive', 'grace'),
    await sessionAction(app.origin, sessionId, 'unarchive', 'grace'),
  ];
  assert.deepEqual(
    actions.map((response) => response.status),
    [204, 204, 200],
  );
  const next = await accepted(
    await post(app.origin, sessionId, userMessage('again')),
  );
  await turnStatus(
    app.origin,
    sessionId,
    next.turnId,
    t.signal,
    (status) => status === 'completed',
  );
  const deleted = await request(app.origin, `/session/${sessionId}`, {
    method: 'DELETE',
    user: 'grace',
  });
  assert.equal(deleted.status, 204);
  const seen = await graceFeed.until((read) =>
    read.some((event) => event.lifecycle === 'deleted'),
  );
  await withFeedEvidence(app.pool, 'grace', seen, (received) =>
    assert.deepEqual(
      received.filter((event) => event.status === undefined),
      [
        { type: 'ready' },
        {
          type: 'change',
          resource: 'conversation',
          id: sessionId,
          title: 'Renamed',
        },
        {
          type: 'change',
          resource: 'conversation',
          id: sessionId,
          lifecycle: 'archived',
        },
        {
          type: 'change',
          resource: 'conversation',
          id: sessionId,
          lifecycle: 'unarchived',
        },
        {
          type: 'change',
          resource: 'conversation',
          id: sessionId,
          lifecycle: 'deleted',
        },
      ],
    ),
  );
  const statuses = seen
    .slice(
      seen.findIndex((event) => event.lifecycle === 'unarchived'),
      seen.findIndex((event) => event.lifecycle === 'deleted'),
    )
    .flatMap((event) =>
      event.status === undefined ? [] : [[event.id, event.status.type]],
    );
  assert.ok(
    statuses.findIndex(([, type]) => type === 'active') <
      statuses.findLastIndex(([, type]) => type === 'idle'),
    JSON.stringify(statuses),
  );
  assert.ok(statuses.every(([id]) => id === sessionId));

  const mine = await sessionAction(
    app.origin,
    mallorySession,
    'title',
    'mallory',
    { title: 'Mine' },
  );
  assert.equal(mine.status, 204);
  const malloryRead = await malloryFeed.until((read) =>
    read.some((event) => event.title === 'Mine'),
  );
  assert.deepEqual(
    malloryRead.filter((event) => event.id === sessionId),
    [],
  );

  const wrongMethod = await request(app.origin, '/events', {
    method: 'POST',
    user: 'grace',
  });
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
  assert.equal(wrongMethod.status, 405);
});

test('GET /session/:sessionId/stream answers 404 for a registered session that has run no turn', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const { session } = await app.client.sessions.create();
  await app.mirror.register({
    sessionId: session.id,
    conversation: { chatId: sessionId, userId: 'grace' },
    agentName: (await app.client.info()).agent.name,
  });

  assert.deepEqual(
    await refused(
      await get(app.origin, `/session/${sessionId}/stream`, 'grace'),
    ),
    { status: 404, code: 'zukhruf/session-stream-not-found' },
  );
  const wrongMethod = await request(
    app.origin,
    `/session/${sessionId}/stream`,
    { method: 'POST', user: 'grace' },
  );
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
  assert.deepEqual(await refused(wrongMethod), {
    status: 405,
    code: 'api/method-not-allowed',
  });
});

test('an approval answered through POST /session/:sessionId runs the approved tool in the same turn, and an answer on a turn that is no longer the latest is refused with 409 and runs nothing', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const asked = await accepted(
    await post(app.origin, sessionId, userMessage('write:alpha')),
  );
  const paused = await streamed(app.origin, sessionId);
  assert.equal(paused.chunks.at(-1)?.type, 'finish');
  const message = paused.message;
  assert.ok(message);
  assert.equal(message.id, asked.turnId);
  const answer = approved(message);
  assert.notDeepEqual(answer.parts, message.parts);

  const answered = await accepted(await post(app.origin, sessionId, answer));
  t.diagnostic(
    `the answer's 202 names ${answered.turnId === asked.turnId ? 'the asking turn' : 'another turn'}`,
  );
  await turnStatus(
    app.origin,
    sessionId,
    answered.turnId,
    t.signal,
    (status) => status === 'completed',
  );
  const read = await waitFor(
    async () => {
      const body = readSchema.parse(
        await (await get(app.origin, `/session/${sessionId}`, 'grace')).json(),
      );
      const outputs = body.messages
        .flatMap((each) => each.parts)
        .flatMap((part) =>
          isToolUIPart(part) && part.state === 'output-available'
            ? [part.output]
            : [],
        );
      assert.deepEqual(outputs, [{ wrote: 'alpha' }]);
      return body;
    },
    { signal: t.signal },
  );

  const later = await accepted(
    await post(app.origin, sessionId, userMessage('hello')),
  );
  await turnStatus(
    app.origin,
    sessionId,
    later.turnId,
    t.signal,
    (status) => status === 'completed',
  );
  const stale = await post(app.origin, sessionId, answer);
  assert.equal(stale.status, 409);
  assert.equal(stale.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await stale.json(), {
    error: 'Session turn is stale',
    cause: {
      code: 'zukhruf/session-turn-stale',
      detail: `The approvals of turn ${asked.turnId} are no longer open in session ${sessionId}`,
    },
  });
  const after = readSchema.parse(
    await (await get(app.origin, `/session/${sessionId}`, 'grace')).json(),
  );
  assert.deepEqual(
    after.turns.map((turn) => [turn.turnId, turn.status]),
    [...new Set([asked.turnId, answered.turnId, later.turnId])].map((id) => [
      id,
      'completed',
    ]),
  );
  assert.ok(read.turns.length > 0);
});

test('archiving a session interrupts its running turn, and deleting one ends its eve session and stops its running turn', async (t) => {
  await using app = await served(t.signal);
  const archivedId = randomUUID();
  const slow = await accepted(
    await post(app.origin, archivedId, userMessage('slow')),
  );
  await turnStatus(
    app.origin,
    archivedId,
    slow.turnId,
    t.signal,
    (status) => status === 'inProgress',
  );
  const archived = await sessionAction(
    app.origin,
    archivedId,
    'archive',
    'grace',
  );
  assert.equal(archived.status, 204, await archived.clone().text());
  assert.equal(
    (
      await turnStatus(
        app.origin,
        archivedId,
        slow.turnId,
        t.signal,
        (status) => status !== 'inProgress',
      )
    ).status,
    'interrupted',
  );

  const deletedId = randomUUID();
  const running = await accepted(
    await post(app.origin, deletedId, userMessage('slow')),
  );
  await turnStatus(
    app.origin,
    deletedId,
    running.turnId,
    t.signal,
    (status) => status === 'inProgress',
  );
  assert.deepEqual(
    await refused(
      await get(
        app.origin,
        `/session/${archivedId}/turn/${running.turnId}`,
        'grace',
      ),
    ),
    { status: 404, code: 'zukhruf/session-turn-not-found' },
  );
  const { sessionId: eveSessionId } = await app.mirror.session({
    chatId: deletedId,
    userId: 'grace',
  });
  const startedAt = performance.now();
  const deleted = await request(app.origin, `/session/${deletedId}`, {
    method: 'DELETE',
    user: 'grace',
  });
  assert.equal(deleted.status, 204, await deleted.clone().text());
  const all = await waitFor(
    async () => {
      const read = await facts(app.origin, eveSessionId);
      assert.ok(read.some((fact) => fact.type === 'session.ended'));
      return read;
    },
    { signal: t.signal },
  );
  t.diagnostic(
    `eve ended the session ${Math.round(performance.now() - startedAt)} ms after DELETE; turn outcomes: ${JSON.stringify(settled(all).map((fact) => fact.data.outcome))}`,
  );
  assert.deepEqual(
    settled(all).map((fact) => fact.data.outcome),
    ['cancelled'],
  );
});

/** A user message with `id` and other text, as a client that reuses an id sends it. */
function edited(message: UIMessage, text: string): UIMessage {
  return { ...message, parts: [{ type: 'text', text }] };
}

test('a POST that repeats a message id answers 202 with its turn again, after the turn and while it runs, and runs nothing; the id with other text is refused with 409 message-id-reused, also when both arrive at once', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const reused = { status: 409, code: 'zukhruf/session-message-id-reused' };

  const question = userMessage('hello');
  const first = await accepted(await post(app.origin, sessionId, question));
  await turnStatus(
    app.origin,
    sessionId,
    first.turnId,
    t.signal,
    (status) => status === 'completed',
  );
  assert.deepEqual(
    await accepted(await post(app.origin, sessionId, question)),
    first,
  );
  assert.deepEqual(
    await refused(await post(app.origin, sessionId, edited(question, 'other'))),
    reused,
  );

  const running = userMessage('slow');
  const slow = await accepted(await post(app.origin, sessionId, running));
  assert.deepEqual(
    await accepted(await post(app.origin, sessionId, running)),
    slow,
  );
  assert.deepEqual(
    await refused(await post(app.origin, sessionId, edited(running, 'other'))),
    reused,
  );
  await turnStatus(
    app.origin,
    sessionId,
    slow.turnId,
    t.signal,
    (status) => status === 'completed',
  );

  const sharedId = randomUUID();
  const both = await Promise.all(
    ['first of two', 'second of two'].map(async (each) => ({
      each,
      response: await post(app.origin, sessionId, userMessage(each, sharedId)),
    })),
  );
  const winner = both.find(({ response }) => response.status === 202);
  const loser = both.find(({ response }) => response.status !== 202);
  assert.ok(winner);
  assert.ok(loser);
  assert.deepEqual(await refused(loser.response), reused);
  const last = await accepted(winner.response);
  await turnStatus(
    app.origin,
    sessionId,
    last.turnId,
    t.signal,
    (status) => status === 'completed',
  );

  const read = await waitFor(
    async () => {
      const body = readSchema.parse(
        await (await get(app.origin, `/session/${sessionId}`, 'grace')).json(),
      );
      assert.equal(body.turns.length, 3);
      return body;
    },
    { signal: t.signal },
  );
  assert.deepEqual(
    read.messages.flatMap((message) =>
      message.role === 'user' ? [text(message)] : [],
    ),
    ['hello', 'slow', winner.each],
  );
  assert.deepEqual(await app.asked(), ['hello', 'slow', winner.each]);
});

test('archiving a session drops the message queued behind its running turn: its POST is refused with 409 session-archived, and the message is never stored or read by the model, not even once the session is unarchived', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const slow = await accepted(
    await post(app.origin, sessionId, userMessage('slow')),
  );
  await turnStatus(
    app.origin,
    sessionId,
    slow.turnId,
    t.signal,
    (status) => status === 'inProgress',
  );
  const tokenBefore = await app.lastLockToken();
  const queued = post(app.origin, sessionId, userMessage('queued behind'));
  // The queued POST finds the 4 s turn running under the session lock, which
  // the archive then waits for: its token shows that it took the lock.
  await waitFor(
    async () => assert.notEqual(await app.lastLockToken(), tokenBefore),
    { signal: t.signal },
  );
  const archived = await sessionAction(
    app.origin,
    sessionId,
    'archive',
    'grace',
  );
  assert.equal(archived.status, 204, await archived.clone().text());
  assert.deepEqual(await refused(await queued), {
    status: 409,
    code: 'zukhruf/session-archived',
  });
  assert.equal(
    (
      await turnStatus(
        app.origin,
        sessionId,
        slow.turnId,
        t.signal,
        (status) => status !== 'inProgress',
      )
    ).status,
    'interrupted',
  );

  const restored = await sessionAction(
    app.origin,
    sessionId,
    'unarchive',
    'grace',
  );
  assert.equal(restored.status, 200);
  const next = await accepted(
    await post(app.origin, sessionId, userMessage('hello')),
  );
  await turnStatus(
    app.origin,
    sessionId,
    next.turnId,
    t.signal,
    (status) => status === 'completed',
  );
  const read = await waitFor(
    async () => {
      const body = readSchema.parse(
        await (await get(app.origin, `/session/${sessionId}`, 'grace')).json(),
      );
      assert.equal(body.turns.at(-1)?.status, 'completed');
      return body;
    },
    { signal: t.signal },
  );
  assert.deepEqual(
    {
      turns: read.turns.map((turn) => [turn.turnId, turn.status]),
      questions: read.messages.flatMap((message) =>
        message.role === 'user' ? [text(message)] : [],
      ),
      asked: (await app.everAsked()).includes('queued behind'),
    },
    {
      turns: [
        [slow.turnId, 'interrupted'],
        [next.turnId, 'completed'],
      ],
      questions: ['slow', 'hello'],
      asked: false,
    },
  );
});

test('a DELETE retried after it was cut short once eve ended the session finishes the delete, and a third answers 404', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const first = await accepted(
    await post(app.origin, sessionId, userMessage('hello')),
  );
  await turnStatus(
    app.origin,
    sessionId,
    first.turnId,
    t.signal,
    (status) => status === 'completed',
  );
  const { sessionId: eveSessionId } = await app.mirror.session({
    chatId: sessionId,
    userId: 'grace',
  });
  await app.client.sessions.attach(eveSessionId).end();

  const remove = () =>
    request(app.origin, `/session/${sessionId}`, {
      method: 'DELETE',
      user: 'grace',
    });
  const retried = await remove();
  assert.equal(retried.status, 204, await retried.clone().text());
  assert.deepEqual(
    await Promise.all(
      [
        await remove(),
        await get(app.origin, `/session/${sessionId}`, 'grace'),
      ].map(refused),
    ),
    [
      { status: 404, code: 'zukhruf/session-not-found' },
      { status: 404, code: 'zukhruf/session-not-found' },
    ],
  );
  assert.deepEqual(await history(app.origin, 'grace'), []);
});

test('a chat another agent registered on the shared mirror schema is absent here: each session route answers 404 and the history leaves it out', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const { session } = await app.client.sessions.create();
  await app.mirror.register({
    sessionId: session.id,
    conversation: { chatId: sessionId, userId: 'grace' },
    agentName: 'another-agent',
  });
  const turnId = `zukhruf-turn:${randomUUID()}:${randomUUID()}`;

  const answers = [
    await get(app.origin, `/session/${sessionId}`, 'grace'),
    await post(app.origin, sessionId, userMessage('hello')),
    await get(app.origin, `/session/${sessionId}/stream`, 'grace'),
    await get(app.origin, `/session/${sessionId}/turn/${turnId}`, 'grace'),
    await cancel(app.origin, `/session/${sessionId}/cancel`, 'grace'),
    await cancel(
      app.origin,
      `/session/${sessionId}/turn/${turnId}/cancel`,
      'grace',
    ),
    await sessionAction(app.origin, sessionId, 'archive', 'grace'),
    await sessionAction(app.origin, sessionId, 'unarchive', 'grace'),
    await sessionAction(app.origin, sessionId, 'title', 'grace', {
      title: 'Mine',
    }),
    await request(app.origin, `/session/${sessionId}`, {
      method: 'DELETE',
      user: 'grace',
    }),
  ];
  assert.deepEqual(
    await Promise.all(answers.map(refused)),
    answers.map(() => ({ status: 404, code: 'zukhruf/session-not-found' })),
  );
  assert.deepEqual(await history(app.origin, 'grace'), []);
  assert.deepEqual(await history(app.origin, 'grace', '?archived=true'), []);
});

/** A receipt as the composer's upload route gives it, for a message's `metadata.uploads`. */
const receipt = {
  path: '/workspace/uploads/a.png',
  name: 'a.png',
  mediaType: 'image/png',
  size: 3,
  url: '/uploads/a.png',
};

/**
 * Holds off every write to `table` with a SHARE lock, which lets reads and
 * row locks through. Disposal lets the writes go on.
 */
async function heldWrites(
  pool: pg.Pool,
  table: 'eve_mirror_messages' | 'eve_mirror_sessions',
) {
  const holder = await pool.connect();
  await holder.query('BEGIN');
  await holder.query(`LOCK TABLE ${table} IN SHARE MODE`);
  return {
    async [Symbol.asyncDispose]() {
      await holder.query('ROLLBACK');
      holder.release();
    },
  };
}

/** How many of the app's connections named `applications` wait for a lock another transaction holds. */
async function lockWaiters(
  pool: pg.Pool,
  applications: string,
): Promise<number> {
  const { rows } = await pool.query<{ waiting: number }>(
    `SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND application_name LIKE $1
        AND wait_event_type = 'Lock'`,
    [applications],
  );
  return rows.at(0)?.waiting ?? 0;
}

/** Leaves `message` as a process does that admitted it and died before it sent it. */
async function leftOpen(
  { pool, mirror }: Pick<Served, 'pool' | 'mirror'>,
  conversation: ConversationId,
  message: UIMessage,
): Promise<void> {
  const { rows } = await pool.query<{ next_line: number }>(
    'SELECT next_line FROM eve_mirror_sessions WHERE chat_id = $1',
    [conversation.chatId],
  );
  await mirror.admit(conversation, {
    key: message.id,
    content: { kind: 'message', message, digest: 'a digest' },
    from: rows.at(0)?.next_line ?? 0,
  });
}

/** What eve's turns and the read hold once eve has settled every turn it started and the mirror has recorded the last. */
function allSettled(
  { origin, mirror, asked }: Pick<Served, 'origin' | 'mirror' | 'asked'>,
  conversation: ConversationId,
  signal: AbortSignal,
) {
  return waitFor(
    async () => {
      const { sessionId, latest } = await mirror.session(conversation);
      const all = await facts(origin, sessionId);
      const started = all.filter((fact) => fact.type === 'turn.started');
      assert.equal(settled(all).length, started.length);
      assert.equal(latest?.turnId, started.at(-1)?.data.turnId);
      assert.notEqual(latest?.status, 'inProgress');
      const read = await mirror.read(conversation);
      return {
        interactions: all
          .filter((fact) => fact.type === 'interaction.settled')
          .map((fact) => [fact.data.outcome, fact.data.reason]),
        turns: settled(all).map((fact) => fact.data.outcome),
        questions: read.messages
          .filter((each) => each.role === 'user')
          .map(text),
        outputs: read.messages
          .flatMap((each) => each.parts)
          .flatMap((part) =>
            isToolUIPart(part) && part.state === 'output-available'
              ? [part.output]
              : [],
          ),
        asked: await asked(),
        open: await mirror.outgoing(conversation),
      };
    },
    { signal },
  );
}

/** The assistant message with a yes to each approval it asks for, as the kit's client posts it. */
function approved(asking: UIMessage): UIMessage {
  return {
    ...asking,
    parts: asking.parts.map((part) =>
      isToolUIPart(part) && part.state === 'approval-requested'
        ? {
            ...part,
            state: 'approval-responded',
            approval: { id: part.approval.id, approved: true },
          }
        : part,
    ),
  };
}

/** The status of an answer to a POST, with the code of a refusal. */
async function outcome(response: Response) {
  const { cause } = z
    .looseObject({ cause: z.looseObject({ code: z.string() }).optional() })
    .parse(await response.json());
  return { status: response.status, code: cause?.code };
}

/** The eve session of grace's conversation, once a request registered it. */
function eveSession(
  mirror: SessionMirror,
  sessionId: string,
  signal: AbortSignal,
): Promise<string> {
  return waitFor(
    async () =>
      (await mirror.session({ chatId: sessionId, userId: 'grace' })).sessionId,
    { signal },
  );
}

test("a message keeps its metadata.uploads in the read when eve and the mirror's leader take it in before the channel has recorded the send", async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const message: UIMessage = {
    ...userMessage('hello'),
    metadata: { uploads: [receipt] },
  };

  let sent: Promise<Response>;
  {
    await using _held = await heldWrites(app.pool, 'eve_mirror_messages');
    sent = post(app.origin, sessionId, message);
    const eveSessionId = await eveSession(app.mirror, sessionId, t.signal);
    // The leader has reached the consumed message once it stored that line,
    // or waits for the channel's transaction to end before it can.
    await waitFor(
      async () => {
        const consumed = (await facts(app.origin, eveSessionId)).some(
          (fact) => fact.type === 'delivery.consumed',
        );
        assert.ok(consumed);
        const { rows } = await app.pool.query(
          `SELECT 1 FROM eve_mirror_lines
            WHERE session_id = $1 AND event->>'type' = 'delivery.consumed'`,
          [eveSessionId],
        );
        assert.ok(
          rows.length === 1 ||
            (await lockWaiters(app.pool, 'eve-mirror-%')) > 0,
        );
      },
      { signal: t.signal },
    );
  }

  const { turnId } = await accepted(await sent);
  await turnStatus(
    app.origin,
    sessionId,
    turnId,
    t.signal,
    (status) => status === 'completed',
  );
  const read = readSchema.parse(
    await (await get(app.origin, `/session/${sessionId}`, 'grace')).json(),
  );
  assert.deepEqual(
    read.messages
      .filter((each) => each.role === 'user')
      .map((each) => [text(each), each.metadata]),
    [['hello', { uploads: [receipt] }]],
  );
});

test("the same POST answers 202 with the first one's turn, and runs nothing again, when every process died after eve took the message and before the channel recorded it", async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const message: UIMessage = {
    ...userMessage('hello'),
    metadata: { uploads: [receipt] },
  };

  let eveSessionId: string;
  {
    await using _held = await heldWrites(app.pool, 'eve_mirror_messages');
    const cut = assert.rejects(post(app.origin, sessionId, message), TypeError);
    eveSessionId = await eveSession(app.mirror, sessionId, t.signal);
    await waitFor(
      async () => {
        assert.equal(settled(await facts(app.origin, eveSessionId)).length, 1);
        assert.equal(await lockWaiters(app.pool, 'eve-channel'), 1);
      },
      { signal: t.signal },
    );
    app.eve.signal('SIGKILL', { to: 'group' });
    await app.eve.ended;
    await cut;
    // Postgres still runs a dead client's waiting statement, which would
    // commit the record once the lock goes.
    await waitFor(
      async () => {
        const { rows } = await app.pool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE datname = current_database()
              AND (application_name = 'eve-channel' OR application_name LIKE 'eve-mirror-%')`,
        );
        assert.equal(rows.length, 0);
      },
      { signal: t.signal },
    );
  }

  await using restarted = await app.restart();
  assert.match(restarted.readyLine, /Listening on/);
  const read = async () =>
    readSchema.parse(
      await (await get(app.origin, `/session/${sessionId}`, 'grace')).json(),
    );
  const [ran] = await waitFor(
    async () => {
      const { turns } = await read();
      assert.deepEqual(
        turns.map((turn) => turn.status),
        ['completed'],
      );
      return turns;
    },
    { signal: t.signal },
  );

  assert.equal(
    (await accepted(await post(app.origin, sessionId, message))).turnId,
    ran.turnId,
  );
  const after = await read();
  assert.deepEqual(
    {
      turns: after.turns.map((turn) => turn.turnId),
      questions: after.messages
        .filter((each) => each.role === 'user')
        .map((each) => [text(each), each.metadata]),
      started: (await facts(app.origin, eveSessionId)).filter(
        (fact) => fact.type === 'turn.started',
      ).length,
      asked: await app.asked(),
    },
    {
      turns: [ran.turnId],
      questions: [['hello', { uploads: [receipt] }]],
      started: 1,
      asked: ['hello'],
    },
  );
});

test('a message that a process admitted and died before sending is sent under its key, with its uploads, ahead of the next message', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const conversation = { chatId: sessionId, userId: 'grace' };
  const completed = (turnId: string) =>
    turnStatus(
      app.origin,
      sessionId,
      turnId,
      t.signal,
      (status) => status === 'completed',
    );
  const first = await accepted(
    await post(app.origin, sessionId, userMessage('hello')),
  );
  await completed(first.turnId);
  await leftOpen(app, conversation, {
    ...userMessage('lost'),
    metadata: { uploads: [receipt] },
  });

  const next = await accepted(
    await post(app.origin, sessionId, userMessage('next')),
  );
  await completed(next.turnId);

  const read = readSchema.parse(
    await (await get(app.origin, `/session/${sessionId}`, 'grace')).json(),
  );
  assert.deepEqual(
    {
      questions: read.messages
        .filter((each) => each.role === 'user')
        .map((each) => [text(each), each.metadata]),
      last: read.turns.at(-1)?.turnId,
      asked: await app.asked(),
      open: await app.mirror.outgoing(conversation),
    },
    {
      questions: [
        ['hello', undefined],
        ['lost', { uploads: [receipt] }],
        ['next', undefined],
      ],
      last: next.turnId,
      asked: ['hello', 'lost', 'next'],
      open: undefined,
    },
  );
});

test("the next POST answers 202 after the open message's one turn when eve already holds that message, and refuses its repeat as a duplicate before any turn takes it in", async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const conversation = { chatId: sessionId, userId: 'grace' };
  const approval = await accepted(
    await post(app.origin, sessionId, userMessage('write:alpha')),
  );
  await streamed(app.origin, sessionId);
  const { sessionId: eveSessionId } = await app.mirror.session(conversation);
  const held = userMessage('held');
  await leftOpen(app, conversation, held);
  // The dead process's send, which the turn paused on its approval keeps waiting.
  const firstSend = await fetch(
    `${app.origin}/eve/v1/session/${eveSessionId}`,
    {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: 'held',
        idempotencyKey: held.id,
        turnPolicy: 'queue',
      }),
    },
  );
  assert.ok(firstSend.ok, await firstSend.text());

  const next = post(app.origin, sessionId, userMessage('next'));
  await waitFor(
    async () => {
      const all = await facts(app.origin, eveSessionId);
      assert.ok(
        all.some((fact) => fact.data.reason === 'duplicate idempotency key'),
      );
      assert.equal(
        all.filter((fact) => fact.type === 'delivery.consumed').length,
        1,
      );
    },
    { signal: t.signal },
  );
  const stopped = await cancel(
    app.origin,
    `/session/${sessionId}/cancel`,
    'grace',
  );
  assert.equal(stopped.status, 204);

  const { turnId } = await accepted(await next);
  await turnStatus(
    app.origin,
    sessionId,
    turnId,
    t.signal,
    (status) => status === 'completed',
  );
  const read = readSchema.parse(
    await (await get(app.origin, `/session/${sessionId}`, 'grace')).json(),
  );
  assert.deepEqual(
    {
      statuses: read.turns.map((turn) => turn.status),
      first: read.turns.at(0)?.turnId,
      last: read.turns.at(-1)?.turnId,
      questions: read.messages.filter((each) => each.role === 'user').map(text),
      asked: await app.asked(),
      open: await app.mirror.outgoing(conversation),
    },
    {
      statuses: ['interrupted', 'completed', 'completed'],
      first: approval.turnId,
      last: turnId,
      questions: ['write:alpha', 'held', 'next'],
      asked: ['write:alpha', 'held', 'next'],
      open: undefined,
    },
  );
});

test('an approval answer that finds an open message is refused with 409 turn-stale once that message is sent, since eve withdraws the approval for it, and so is the same answer posted again; neither reaches the model', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const conversation = { chatId: sessionId, userId: 'grace' };
  await accepted(await post(app.origin, sessionId, userMessage('write:alpha')));
  const { message: asking } = await streamed(app.origin, sessionId);
  assert.ok(asking);
  await leftOpen(app, conversation, userMessage('lost'));

  const answer = await outcome(
    await post(app.origin, sessionId, approved(asking)),
  );
  const again = await outcome(
    await post(app.origin, sessionId, approved(asking)),
  );

  assert.deepStrictEqual(
    { answer, again, ...(await allSettled(app, conversation, t.signal)) },
    {
      answer: { status: 409, code: 'zukhruf/session-turn-stale' },
      again: { status: 409, code: 'zukhruf/session-turn-stale' },
      interactions: [['withdrawn', 'superseded-by-message']],
      turns: ['completed'],
      questions: ['write:alpha', 'lost'],
      outputs: [],
      asked: ['write:alpha', 'lost'],
      open: undefined,
    },
  );
});

test('an approval answer is accepted and runs the tool when the open message is the one whose turn asked for it, since eve ignores the repeat and still waits', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const conversation = { chatId: sessionId, userId: 'grace' };
  const question = userMessage('write:alpha');
  await accepted(await post(app.origin, sessionId, question));
  const { message: asking } = await streamed(app.origin, sessionId);
  assert.ok(asking);
  // As a process does that died after eve took the message: it is open from the line it was admitted at.
  await app.mirror.admit(conversation, {
    key: question.id,
    content: { kind: 'message', message: question, digest: 'a digest' },
    from: 0,
  });

  const answer = await outcome(
    await post(app.origin, sessionId, approved(asking)),
  );

  // Before the wait: a refused answer leaves the turn paused, and it never settles.
  assert.deepStrictEqual(answer, { status: 202, code: undefined });
  assert.deepStrictEqual(await allSettled(app, conversation, t.signal), {
    interactions: [['accepted', undefined]],
    turns: ['completed'],
    questions: ['write:alpha'],
    outputs: [{ wrote: 'alpha' }],
    asked: ['write:alpha', 'write:alpha'],
    open: undefined,
  });
});

test('an approval answer is refused with 409 turn-stale once a message sent meanwhile joined the paused turn, which keeps its id, and never reaches the model', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const conversation = { chatId: sessionId, userId: 'grace' };
  await accepted(await post(app.origin, sessionId, userMessage('write:alpha')));
  const { message: asking } = await streamed(app.origin, sessionId);
  assert.ok(asking);
  const joined = await accepted(
    await post(app.origin, sessionId, userMessage('hello')),
  );

  const answer = await outcome(
    await post(app.origin, sessionId, approved(asking)),
  );

  assert.deepStrictEqual(
    {
      joined: joined.turnId,
      answer,
      ...(await allSettled(app, conversation, t.signal)),
    },
    {
      joined: asking.id,
      answer: { status: 409, code: 'zukhruf/session-turn-stale' },
      interactions: [['withdrawn', 'superseded-by-message']],
      turns: ['completed'],
      questions: ['write:alpha', 'hello'],
      outputs: [],
      asked: ['write:alpha', 'hello'],
      open: undefined,
    },
  );
});

test("a regenerate that finds an open message is refused with 409 regenerate-refused once that message is sent, also before the mirror's leader has recorded its turn, and regenerates nothing", async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const conversation = { chatId: sessionId, userId: 'grace' };
  const asked = userMessage('hello');
  await accepted(await post(app.origin, sessionId, asked));
  await allSettled(app, conversation, t.signal);
  await leftOpen(app, conversation, userMessage('lost'));

  let answered = false;
  let regenerated: Promise<Response>;
  {
    // Neither the leader's commit of the open message's turn nor the mark of
    // a regenerate that goes on gets through.
    await using _held = await heldWrites(app.pool, 'eve_mirror_sessions');
    regenerated = post(app.origin, sessionId, asked, {
      trigger: 'regenerate-message',
    }).finally(() => {
      answered = true;
    });
    await waitFor(
      async () => {
        assert.ok(
          answered || (await lockWaiters(app.pool, 'eve-channel')) === 1,
        );
      },
      { signal: t.signal },
    );
  }
  const answer = await outcome(await regenerated);

  assert.deepStrictEqual(
    { answer, ...(await allSettled(app, conversation, t.signal)) },
    {
      answer: { status: 409, code: 'zukhruf/session-regenerate-refused' },
      interactions: [],
      turns: ['completed', 'completed'],
      questions: ['hello', 'lost'],
      outputs: [],
      asked: ['hello', 'lost'],
      open: undefined,
    },
  );
});
