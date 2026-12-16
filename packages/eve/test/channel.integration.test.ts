import { TemporaryFiles } from '@zukhruf/fs';
import { waitFor } from '@zukhruf/testing/async';
import {
  type UIMessage,
  type UIMessageChunk,
  isTextUIPart,
  parseJsonEventStream,
  readUIMessageStream,
  uiMessageChunkSchema,
} from 'ai';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';

import { PostgresContextStore } from '@deepagents/context';
import {
  AgentThread,
  ZUKHRUF_SESSION_ID_HEADER,
  ZUKHRUF_TURN_ID_HEADER,
} from '@deepagents/sessions';

import {
  builtApp,
  credentials,
  startedEve,
  worldDatabase,
  worldEnv,
} from './eve-app.ts';
import { eveClient, mirrorPool, openMirror, running } from './mirror-host.ts';

/** The answer the fixture's model streams for "markdown", in five deltas. */
const markdown = 'Here is **bold** and a [link](https://example.com/docs).';

/** The basic credentials of a person the channel admits, as `httpBasic` names them. */
function basic(user: 'grace' | 'mallory') {
  return `Basic ${Buffer.from(`${user}:${credentials.password}`).toString('base64')}`;
}

/**
 * A real eve app on the Postgres world with the deepagents channel, the
 * regenerate strategy and the mirror's leader in this process. Disposal
 * stops the app and drops its database.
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
    const env = {
      ...worldEnv(database.connectionString, {}),
      TEST_PROMPTS_FILE: promptsFile,
    };
    const app = resources.use(
      await builtApp(
        {
          overlays: ['regenerate-fixture', 'channel-fixture'],
          prewarm: false,
          env,
        },
        signal,
      ),
    );
    const eve = resources.use(await startedEve(app.path, env, signal));
    const client = eveClient(eve.origin);
    const mirror = resources.use(await openMirror(pool, client));
    resources.use(running(mirror));
    const moved = resources.move();
    return {
      origin: eve.origin,
      client,
      pool,
      mirror,
      async [Symbol.asyncDispose]() {
        await moved.disposeAsync();
      },
    };
  } catch (error) {
    await resources.disposeAsync();
    throw error;
  }
}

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
  assert.ok(response.body !== null);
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

  // eve ignores a send whose idempotency key it remembers and names no turn
  // for it, so a retry is refused where the old engine answered its turn id.
  assert.deepEqual(await refused(await post(app.origin, sessionId, first)), {
    status: 409,
    code: 'zukhruf/session-delivery-started-no-turn',
  });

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
        z.strictObject({ name: z.string(), tools: z.array(z.string()) }),
      ),
      capabilities: z.record(z.string(), z.strictObject({ href: z.string() })),
    })
    .parse(await info.json());
  const name = (await app.client.info()).agent.name;
  assert.equal(described.root, name);
  assert.deepEqual(
    described.agents.map((agent) => agent.name),
    [name],
  );
  assert.deepEqual(described.capabilities, { chat: { href: '/session' } });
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
    posted(`/session/${sessionId}`, '{'),
  ]);
  assert.deepEqual(await Promise.all(answers.map(refused)), [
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
  assert.equal(wrongSessionMethod.headers.get('allow'), 'GET, POST');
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
  const statuses = both.map((response) => response.status).sort();
  assert.deepEqual(statuses, [202, 409]);
  const [winner] = both.filter((response) => response.status === 202);
  const [loser] = both.filter((response) => response.status === 409);
  assert.ok(winner !== undefined && loser !== undefined);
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
