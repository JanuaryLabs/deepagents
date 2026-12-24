import { type Clock, createClock } from '@sinonjs/fake-timers';
import { test } from '@zukhruf/parameterized-test';
import { Hono } from 'hono';
import assert from 'node:assert/strict';
import { getTestContext } from 'node:test';
import { z } from 'zod';

import type {
  AgentPluginDefinition,
  AgentPluginInitialization,
} from '@deepagents/agent';
import {
  type HttpEnv,
  type HttpProjection,
  http,
  projectHttp,
} from '@deepagents/agent/http';
import type { StreamPart } from '@deepagents/context';
import { ZUKHRUF_SESSION_ID_HEADER } from '@deepagents/sessions';

import { TestLocal } from '../../testing/per-test-local.fixture.ts';

type TestRuntime = Parameters<typeof http>[0];

// The tests of this file run at the same time (ADR 0026 of @zukhruf/nx), and
// the events route arms its heartbeat with the process's setInterval. With
// t.mock.timers, which replaces the timers of the whole process, the heartbeat
// test's tick also fired the heartbeat of each events stream open beside it, a
// frame that the other events tests parse as JSON (#6864). The timers are
// replaced once here: a timer set in a test that has a clock runs on that
// clock, every other on the real timers, and a clear goes to the timers that made the
// timer: the calling test's clock, or the real ones.
const clocks = new TestLocal<Clock>();
type FakeTimer = ReturnType<Clock['setTimeout']>;
const fakeTimers = new Set<unknown>();
const realTimers = { setTimeout, clearTimeout, setInterval, clearInterval };
function onTestClock(name: 'setTimeout' | 'setInterval') {
  return (
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    const clock = clocks.get(getTestContext());
    if (!clock) return realTimers[name](callback, delay, ...args);
    const timer = clock[name](callback, delay, ...args);
    fakeTimers.add(timer);
    return timer;
  };
}
function isFakeTimer(timer: unknown): timer is FakeTimer {
  return fakeTimers.has(timer);
}
function onMaker(name: 'clearTimeout' | 'clearInterval') {
  return (timer?: NodeJS.Timeout | FakeTimer) => {
    if (!isFakeTimer(timer)) {
      realTimers[name](timer);
      return;
    }
    clocks.get(getTestContext())?.[name](timer);
    fakeTimers.delete(timer);
  };
}
Object.assign(globalThis, {
  setTimeout: onTestClock('setTimeout'),
  setInterval: onTestClock('setInterval'),
  clearTimeout: onMaker('clearTimeout'),
  clearInterval: onMaker('clearInterval'),
});

/** Error bodies the HTTP plugin's error handler writes as `{ cause, error }`. */
const errorBodySchema = z.looseObject({
  cause: z.looseObject({ code: z.string() }),
});

/** An owner event as GET /events writes it, with the fields these tests read. */
const ownerEventSchema = z.looseObject({
  type: z.string(),
  resource: z.string().optional(),
  id: z.string().optional(),
  payload: z.string().optional(),
});

/** The owner event of one SSE data frame. */
function eventIn(frame: string) {
  return ownerEventSchema.parse(JSON.parse(frame.slice('data: '.length)));
}

/** The 202 body written for an accepted turn. */
const acceptedBodySchema = z.looseObject({
  ok: z.boolean(),
  sessionId: z.string(),
  turnId: z.string(),
});

/** `/info` discovery: each capability is published under its mounted href. */
const discoverySchema = z.looseObject({
  capabilities: z.record(z.string(), z.looseObject({ href: z.string() })),
});

const MOUNT_PATH = '/zukhruf/v1';
const mounted = (path: string) => `${MOUNT_PATH}${path}`;

const runtimeInfo = {
  root: 'assistant',
  agents: [
    {
      name: 'assistant',
      model: { provider: 'test', modelId: 'test-model' },
      tools: ['search'],
      subagents: [],
    },
  ],
} satisfies TestRuntime['info'];

/** The fake host installs one plugin, so its running phase has the definition's type. */
function initializedFrom<Running extends object>(
  installed: {
    readonly definition: AgentPluginDefinition;
    readonly running: object;
  },
  definition: AgentPluginDefinition<Running>,
): installed is typeof installed & {
  readonly running: AgentPluginInitialization & Running;
} {
  return installed.definition === definition;
}

const idleSession = {
  messages: [],
  turns: [],
  status: { type: 'idle' as const },
};

const idleObservation = {
  async read() {
    return idleSession;
  },
  async cancel() {
    return { state: 'exited' as const };
  },
  async resume() {
    return null;
  },
  async status() {
    return undefined;
  },
};

function createRuntime(overrides: Partial<TestRuntime> = {}) {
  const runtime: TestRuntime = {
    info: runtimeInfo,
    plugin() {
      throw new Error('plugin is not installed');
    },
    async createSession() {},
    async deleteSession() {
      throw new Error('this test never deletes a session');
    },
    async archiveSession() {
      throw new Error('this test never archives a session');
    },
    async unarchiveSession() {
      throw new Error('this test never unarchives a session');
    },
    async setSessionTitle() {
      throw new Error('this test never renames a session');
    },
    async enqueue() {
      return {
        id: 'internal-turn-id',
        stream: new ReadableStream<StreamPart>(),
      };
    },
    async listHistory() {
      return [];
    },
    observe() {
      return idleObservation;
    },
    async sessionExists() {
      return true;
    },
    async subscribeConversationStatus() {
      return {
        async *[Symbol.asyncIterator]() {},
      };
    },
  };
  return Object.assign(runtime, overrides);
}

function createApp(runtime: TestRuntime, ...projections: HttpProjection[]) {
  const app = new Hono<HttpEnv>();
  app.use(async (context, next) => {
    context.set('userId', 'user-1');
    await next();
  });
  app.route(MOUNT_PATH, http(runtime, ...projections));
  app.get('/health', (context) => context.text('ok'));
  return app;
}

function createUnauthenticatedApp(
  runtime: TestRuntime,
  ...projections: HttpProjection[]
) {
  const app = new Hono<HttpEnv>();
  app.route(MOUNT_PATH, http(runtime, ...projections));
  return app;
}

test('POST /zukhruf/v1/session/:sessionId creates, retries, and continues one client-named session', async () => {
  const sessionId = '9d1f5c40-f250-4aa9-8979-2e0ef4fc2c15';
  const created: Array<{ chatId: string; userId: string }> = [];
  const enqueued: Array<{
    conversation: { chatId: string; userId: string };
    turn: Parameters<TestRuntime['enqueue']>[1];
  }> = [];
  let exists = false;
  const runtime = createRuntime({
    async createSession(conversation) {
      created.push(conversation);
      exists = true;
    },
    async enqueue(conversation, turn) {
      enqueued.push({ conversation, turn });
      return {
        id: 'internal-turn-id',
        stream: new ReadableStream<StreamPart>(),
      };
    },
    async sessionExists() {
      return exists;
    },
  });

  const app = createApp(runtime);
  const message = {
    id: 'message-1',
    role: 'user' as const,
    parts: [
      { type: 'text' as const, text: 'Hello' },
      {
        type: 'file' as const,
        mediaType: 'text/plain',
        filename: 'note.txt',
        url: 'data:text/plain;base64,bm90ZQ==',
      },
    ],
    metadata: { locale: { language: 'Arabic' } },
  };
  const path = mounted('/session/:sessionId').replace(':sessionId', sessionId);
  const send = (
    nextMessage: Parameters<TestRuntime['enqueue']>[1]['message'] = message,
  ) =>
    app.request(path, {
      body: JSON.stringify({
        sessionId,
        message: nextMessage,
        trigger: 'submit-message',
      }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });

  const first = await send();
  const firstBody = acceptedBodySchema.parse(await first.json());
  const retry = await send();
  const retryBody = acceptedBodySchema.parse(await retry.json());
  const continuation = {
    id: 'message-2',
    role: 'user' as const,
    parts: [{ type: 'text' as const, text: 'Continue' }],
  };
  const continued = await send(continuation);

  assert.equal(first.status, 202);
  assert.equal(retry.status, 202);
  assert.equal(continued.status, 202);
  assert.equal(firstBody.ok, true);
  assert.equal(firstBody.sessionId, sessionId);
  assert.equal(
    first.headers.get(ZUKHRUF_SESSION_ID_HEADER),
    firstBody.sessionId,
  );
  assert.equal(retryBody.sessionId, firstBody.sessionId);
  assert.equal(firstBody.turnId, 'internal-turn-id');
  assert.deepEqual(created, [{ chatId: sessionId, userId: 'user-1' }]);
  assert.deepEqual(enqueued, [
    {
      conversation: { chatId: firstBody.sessionId, userId: 'user-1' },
      turn: { message, trigger: 'submit-message' },
    },
    {
      conversation: { chatId: firstBody.sessionId, userId: 'user-1' },
      turn: { message, trigger: 'submit-message' },
    },
    {
      conversation: { chatId: sessionId, userId: 'user-1' },
      turn: { message: continuation, trigger: 'submit-message' },
    },
  ]);

  const health = await app.request('/health');
  assert.equal(health.status, 200);
  assert.equal(await health.text(), 'ok');
});

test('POST /zukhruf/v1/session validates its public boundary', async (t) => {
  const sessionId = '9d1f5c40-f250-4aa9-8979-2e0ef4fc2c15';
  const app = createApp(createRuntime({ sessionExists: async () => false }));
  const request = (input: {
    body?: string;
    headers?: Record<string, string>;
    method?: string;
  }) =>
    app.request(
      mounted('/session/:sessionId').replace(':sessionId', sessionId),
      {
        ...input,
        method: input.method ?? 'POST',
      },
    );

  await t.test('requires the client UUID in the route', async () => {
    const response = await app.request(mounted('/session'), {
      body: JSON.stringify({
        sessionId,
        message: {
          id: 'message-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Hello' }],
        },
        trigger: 'submit-message',
      }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });
    assert.equal(response.status, 404);
  });

  await t.test('requires a valid client UUID', async () => {
    const response = await app.request(mounted('/session/not-a-uuid'), {
      body: JSON.stringify({
        sessionId: 'not-a-uuid',
        message: {
          id: 'message-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Hello' }],
        },
        trigger: 'submit-message',
      }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });
    assert.equal(response.status, 400);
  });

  await t.test('requires matching route and body UUIDs', async () => {
    const response = await request({
      body: JSON.stringify({
        sessionId: '497f6eca-6276-4993-bfeb-53cbbbba6f08',
        message: {
          id: 'message-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Hello' }],
        },
        trigger: 'submit-message',
      }),
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(response.status, 400);
  });

  await t.test('requires a valid AI SDK message', async () => {
    const response = await request({
      body: JSON.stringify({
        sessionId,
        message: { id: 'message-1', role: 'user', parts: [] },
        trigger: 'submit-message',
      }),
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(response.status, 400);
    const body = errorBodySchema.parse(await response.json());
    assert.equal(body.cause.code, 'api/validation-failed');
  });

  await t.test(
    'accepts only sessionId, message, trigger, tools, and elements',
    async () => {
      const response = await request({
        body: JSON.stringify({
          sessionId,
          input: 'legacy',
          message: {
            id: 'message-1',
            role: 'user',
            parts: [{ type: 'text', text: 'Hello' }],
          },
          trigger: 'submit-message',
        }),
        headers: { 'content-type': 'application/json' },
      });
      assert.equal(response.status, 400);
    },
  );

  await t.test('validates client tool definitions', async () => {
    const response = await request({
      body: JSON.stringify({
        sessionId,
        message: {
          id: 'message-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Hello' }],
        },
        tools: {
          ask_user_question: { description: '', inputSchema: [] },
        },
        trigger: 'submit-message',
      }),
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(response.status, 400);
  });

  await t.test('does not regenerate before a session exists', async () => {
    const response = await request({
      body: JSON.stringify({
        sessionId,
        message: {
          id: 'message-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Hello' }],
        },
        trigger: 'regenerate-message',
      }),
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(response.status, 400);
  });

  await t.test('reports malformed JSON with a stable error code', async () => {
    const response = await request({
      body: '{',
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(response.status, 400);
    const body = errorBodySchema.parse(await response.json());
    assert.equal(body.cause.code, 'api/invalid-json');
  });

  await t.test('accepts a large request body', async () => {
    const response = await request({
      body: JSON.stringify({
        sessionId,
        message: {
          id: 'message-1',
          role: 'user',
          parts: [{ type: 'text', text: 'x'.repeat(11 * 1024) }],
        },
        trigger: 'submit-message',
      }),
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(response.status, 202);
  });

  const elementsRequest = (elements: unknown) =>
    request({
      body: JSON.stringify({
        sessionId,
        message: {
          id: 'message-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Hello' }],
        },
        elements,
        trigger: 'submit-message',
      }),
      headers: { 'content-type': 'application/json' },
    });

  await t.test('rejects an invalid element descriptor', async () => {
    const response = await elementsRequest([
      { name: 'BadName', allowedAttributes: [] },
    ]);
    assert.equal(response.status, 400);
  });

  await t.test('rejects executable fields on element descriptors', async () => {
    const response = await elementsRequest([
      {
        name: 'sneaky',
        allowedAttributes: [],
        component: 'globalThis.alert("owned")',
      },
    ]);
    assert.equal(response.status, 400);
  });

  await t.test('rejects duplicate element names', async () => {
    const response = await elementsRequest([
      { name: 'twin', allowedAttributes: ['a'] },
      { name: 'twin', allowedAttributes: ['b'] },
    ]);
    assert.equal(response.status, 400);
  });

  await t.test('rejects an oversized element catalog', async () => {
    const response = await elementsRequest(
      Array.from({ length: 101 }, (_, i) => ({
        name: `el-${i}`,
        allowedAttributes: ['a'],
      })),
    );
    assert.equal(response.status, 400);
  });

  await t.test('rejects reserved element attributes', async () => {
    const response = await elementsRequest([
      { name: 'clobbered', allowedAttributes: ['id'] },
    ]);
    assert.equal(response.status, 400);
  });
});

void test.each(
  [
    { name: 'U+0000 in message text', text: 'a\u0000b' },
    { name: 'a lone high surrogate in message text', text: 'a\uD800b' },
    { name: 'a lone low surrogate in message text', text: 'a\uDC00b' },
    {
      name: 'U+0000 in a client tool description',
      text: 'Hi',
      tools: {
        ask_user_question: {
          description: 'a\u0000b',
          inputSchema: { type: 'object' },
        },
      },
    },
  ],
  ({ name, text, tools }) =>
    test(`POST /zukhruf/v1/session/:sessionId refuses ${name} before any write`, async () => {
      const writes: string[] = [];
      const app = createApp(
        createRuntime({
          sessionExists: async () => false,
          async createSession() {
            writes.push('createSession');
          },
          async enqueue() {
            writes.push('enqueue');
            return { id: 'turn-1', stream: new ReadableStream<StreamPart>() };
          },
        }),
      );
      const sessionId = '0b7f9d3e-58a4-4c1e-9f7a-3d2b6c8e1a40';

      const response = await app.request(mounted(`/session/${sessionId}`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          message: {
            id: 'message-1',
            role: 'user',
            parts: [{ type: 'text', text }],
          },
          tools,
          trigger: 'submit-message',
        }),
      });

      assert.equal(response.status, 400);
      const body = errorBodySchema.parse(await response.json());
      assert.equal(body.cause.code, 'api/validation-failed');
      assert.deepEqual(writes, []);
    }),
);

test('POST /zukhruf/v1/session/:sessionId accepts Arabic, emoji, a subdivision flag and a variation selector', async () => {
  const enqueued: string[] = [];
  const app = createApp(
    createRuntime({
      async enqueue(_conversation, request) {
        const part = request.message.parts.at(0);
        if (part?.type === 'text') enqueued.push(part.text);
        return { id: 'turn-1', stream: new ReadableStream<StreamPart>() };
      },
    }),
  );
  const sessionId = '6c2e4a18-93b7-4f05-8d1a-5e7c9b3f2d61';
  const text =
    'ما الجرعة؟ 👩🏽‍⚕️ \u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F} 葛\u{E0100}';

  const response = await app.request(mounted(`/session/${sessionId}`), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      message: {
        id: 'message-1',
        role: 'user',
        parts: [{ type: 'text', text }],
      },
      trigger: 'submit-message',
    }),
  });

  assert.equal(response.status, 202);
  assert.deepEqual(enqueued, [text]);
});

test('POST /zukhruf/v1/session/:sessionId continues an existing session', async () => {
  const sessionId = '9d1f5c40-f250-5aa9-8979-2e0ef4fc2c15';
  const enqueued: Array<{
    conversation: { chatId: string; userId: string };
    turn: Parameters<TestRuntime['enqueue']>[1];
  }> = [];
  const runtime = createRuntime({
    async enqueue(conversation, turn) {
      enqueued.push({ conversation, turn });
      return {
        id: 'internal-turn-id',
        stream: new ReadableStream<StreamPart>(),
      };
    },
  });
  const path = mounted('/session/:sessionId').replace(':sessionId', sessionId);
  const message = {
    id: 'message-2',
    role: 'user' as const,
    parts: [{ type: 'text' as const, text: 'Continue' }],
    metadata: { locale: { language: 'Arabic' } },
  };
  const tools = {
    ask_user_question: {
      description: 'Ask the user a question',
      inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: { question: { type: 'string' } },
        required: ['question'],
      },
    },
  };
  const elements = [
    {
      name: 'followup',
      description: 'Suggest a follow-up question',
      allowedAttributes: ['question'],
    },
  ];
  const response = await createApp(runtime).request(path, {
    body: JSON.stringify({
      sessionId,
      message,
      tools,
      elements,
      trigger: 'submit-message',
    }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  });

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    ok: true,
    sessionId,
    turnId: 'internal-turn-id',
  });
  assert.deepEqual(enqueued, [
    {
      conversation: { chatId: sessionId, userId: 'user-1' },
      turn: { message, tools, elements, trigger: 'submit-message' },
    },
  ]);

  const regenerated = await createApp(runtime).request(path, {
    body: JSON.stringify({
      sessionId,
      message,
      trigger: 'regenerate-message',
    }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  });
  assert.equal(regenerated.status, 202);
  assert.deepEqual(enqueued[1], {
    conversation: { chatId: sessionId, userId: 'user-1' },
    turn: { message, trigger: 'regenerate-message' },
  });

  const assistant = {
    id: 'internal-turn-id',
    role: 'assistant' as const,
    parts: [{ type: 'text' as const, text: 'Client supplied continuation' }],
  };
  const continued = await createApp(runtime).request(path, {
    body: JSON.stringify({
      sessionId,
      message: assistant,
      trigger: 'submit-message',
    }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  });
  assert.equal(continued.status, 202);
  assert.deepEqual(enqueued[2], {
    conversation: { chatId: sessionId, userId: 'user-1' },
    turn: { message: assistant, trigger: 'submit-message' },
  });

  const invalidAssistantRegeneration = await createApp(runtime).request(path, {
    body: JSON.stringify({
      sessionId,
      message: {
        id: 'assistant-1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Old response' }],
      },
      trigger: 'regenerate-message',
    }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  });
  assert.equal(invalidAssistantRegeneration.status, 400);
});

test('GET /zukhruf/v1/session/:sessionId returns the authenticated conversation', async () => {
  const sessionId = '9d1f5c40-f250-5aa9-8979-2e0ef4fc2c15';
  const messages = [
    {
      id: 'message-1',
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: 'Hello' }],
    },
  ];
  const observed: Array<{ chatId: string; userId: string }> = [];
  const runtime = createRuntime({
    observe(conversation) {
      observed.push(conversation);
      return {
        ...idleObservation,
        read: () => Promise.resolve({ ...idleSession, messages }),
      };
    },
  });

  const response = await createApp(runtime).request(
    mounted('/session/:sessionId').replace(':sessionId', sessionId),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    sessionId,
    messages,
    turns: [],
    status: { type: 'idle' },
  });
  assert.deepEqual(observed, [{ chatId: sessionId, userId: 'user-1' }]);
});

test('POST /zukhruf/v1/session/:sessionId/cancel cancels the current turn', async () => {
  const sessionId = '9d1f5c40-f250-5aa9-8979-2e0ef4fc2c15';
  const cancelled: Array<{ chatId: string; userId: string }> = [];
  const runtime = createRuntime({
    observe(conversation) {
      return {
        ...idleObservation,
        async cancel() {
          cancelled.push(conversation);
          return { state: 'exited' as const };
        },
      };
    },
  });
  const path = mounted('/session/:sessionId/cancel').replace(
    ':sessionId',
    sessionId,
  );
  const app = createApp(runtime);
  const response = await app.request(path, { method: 'POST' });

  assert.equal(response.status, 204);
  assert.equal(await response.text(), '');
  assert.deepEqual(cancelled, [{ chatId: sessionId, userId: 'user-1' }]);

  const wrongMethod = await app.request(path);
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
});

test('GET /zukhruf/v1/session/:sessionId/turn/:turnId exposes the exact durable turn outcome', async () => {
  const sessionId = '9d1f5c40-f250-5aa9-8979-2e0ef4fc2c15';
  const turnId =
    'zukhruf-turn:9d1f5c40-f250-5aa9-8979-2e0ef4fc2c15:e4ee8b3c-9054-5bc1-9d88-a0db1a40f759';
  const observed: string[] = [];
  const runtime = createRuntime({
    observe() {
      return {
        ...idleObservation,
        async status(id?: string) {
          observed.push(id ?? 'current');
          return {
            status: 'failed' as const,
            startedAt: 1_000,
            finishedAt: 2_000,
            error: 'model crashed',
          };
        },
      };
    },
  });
  const path = mounted('/session/:sessionId/turn/:turnId')
    .replace(':sessionId', sessionId)
    .replace(':turnId', turnId);
  const response = await createApp(runtime).request(path);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    sessionId,
    turnId,
    status: 'failed',
    startedAt: 1_000,
    finishedAt: 2_000,
    error: 'model crashed',
  });
  assert.deepEqual(observed, [turnId]);
});

test('POST /zukhruf/v1/session/:sessionId/turn/:turnId/cancel cancels only that turn', async () => {
  const sessionId = '9d1f5c40-f250-5aa9-8979-2e0ef4fc2c15';
  const turnId =
    'zukhruf-turn:9d1f5c40-f250-5aa9-8979-2e0ef4fc2c15:e4ee8b3c-9054-5bc1-9d88-a0db1a40f759';
  const cancelled: Array<string | undefined> = [];
  const runtime = createRuntime({
    observe() {
      return {
        ...idleObservation,
        async cancel(id?: string) {
          cancelled.push(id);
          return { state: 'exited' as const };
        },
      };
    },
  });
  const path = mounted('/session/:sessionId/turn/:turnId/cancel')
    .replace(':sessionId', sessionId)
    .replace(':turnId', turnId);
  const response = await createApp(runtime).request(path, { method: 'POST' });

  assert.equal(response.status, 204);
  assert.deepEqual(cancelled, [turnId]);
});

test('GET /zukhruf/v1/session/:sessionId/stream replays and tails the authenticated session', async () => {
  const observed: Array<{ chatId: string; userId: string }> = [];
  const runtime = createRuntime({
    observe(conversation) {
      observed.push(conversation);
      return {
        ...idleObservation,
        async resume() {
          return new ReadableStream<StreamPart>({
            start(controller) {
              controller.enqueue({
                delta: 'Hello',
                id: 'text-1',
                type: 'text-delta',
              });
              controller.close();
            },
          });
        },
      };
    },
  });
  const app = createApp(runtime);
  const sessionId = '9d1f5c40-f250-5aa9-8979-2e0ef4fc2c15';

  const response = await app.request(
    mounted('/session/:sessionId/stream').replace(':sessionId', sessionId),
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(response.headers.get('x-vercel-ai-ui-message-stream'), 'v1');
  const events = (await response.text()).trim().split('\n\n');
  assert.deepEqual(JSON.parse(events[0].slice('data: '.length)), {
    delta: 'Hello',
    id: 'text-1',
    type: 'text-delta',
  });
  assert.equal(events[1], 'data: [DONE]');
  assert.deepEqual(observed, [{ chatId: sessionId, userId: 'user-1' }]);
});

test('GET /zukhruf/v1/session/:sessionId/stream returns 404 without a durable stream', async () => {
  const app = createApp(createRuntime());
  const path = mounted('/session/:sessionId/stream').replace(
    ':sessionId',
    '9d1f5c40-f250-5aa9-8979-2e0ef4fc2c15',
  );

  const response = await app.request(path);
  assert.equal(response.status, 404);
  const body = errorBodySchema.parse(await response.json());
  assert.equal(body.cause.code, 'zukhruf/session-stream-not-found');

  const wrongMethod = await app.request(path, { method: 'POST' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
  const wrongMethodBody = errorBodySchema.parse(await wrongMethod.json());
  assert.equal(wrongMethodBody.cause.code, 'api/method-not-allowed');
});

test('GET /zukhruf/v1/info and health expose runtime and deployment metadata', async () => {
  const runtime = createRuntime();
  const authenticated = createApp(runtime);
  const info = await authenticated.request(mounted('/info'));
  assert.equal(info.status, 200);
  assert.deepEqual(await info.json(), {
    ...runtime.info,
    capabilities: {
      history: { href: mounted('/history') },
      chat: { href: mounted('/session') },
      events: { href: mounted('/events') },
      archive: { href: mounted('/session') },
      unarchive: { href: mounted('/session') },
      delete: { href: mounted('/session') },
      title: { href: mounted('/session') },
    },
  });

  const unauthenticated = createUnauthenticatedApp(runtime);
  const health = await unauthenticated.request(mounted('/health'));
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const head = await unauthenticated.request(mounted('/health'), {
    method: 'HEAD',
  });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');

  const protectedInfo = await unauthenticated.request(mounted('/info'));
  assert.equal(protectedInfo.status, 401);
  assert.equal(
    errorBodySchema.parse(await protectedInfo.json()).cause.code,
    'api/unauthenticated',
  );
});

test('discovery follows the host-selected Hono mount', async () => {
  const app = new Hono<HttpEnv>();
  app.use(async (context, next) => {
    context.set('userId', 'user-1');
    await next();
  });
  app.route('/chosen/by-host', http(createRuntime()));

  const discovery = discoverySchema.parse(
    await (await app.request('/chosen/by-host/info')).json(),
  );
  assert.deepEqual(discovery.capabilities, {
    history: { href: '/chosen/by-host/history' },
    chat: { href: '/chosen/by-host/session' },
    events: { href: '/chosen/by-host/events' },
    archive: { href: '/chosen/by-host/session' },
    unarchive: { href: '/chosen/by-host/session' },
    delete: { href: '/chosen/by-host/session' },
    title: { href: '/chosen/by-host/session' },
  });
});

test('each advertised session action reaches its route', async () => {
  const sessionId = '9d1f5c40-f250-5aa9-8979-2e0ef4fc2c15';
  const calls: unknown[] = [];
  const historyItem = {
    chatId: sessionId,
    userId: 'user-1',
    createdAt: 1,
    updatedAt: 2,
    messageCount: 1,
    status: { type: 'active' as const, activeFlags: [] },
  };
  const app = createApp(
    createRuntime({
      async archiveSession(conversation) {
        calls.push(['archive', conversation]);
      },
      async unarchiveSession(conversation) {
        calls.push(['unarchive', conversation]);
        return historyItem;
      },
      async setSessionTitle(conversation, title) {
        calls.push(['title', conversation, title]);
      },
      async deleteSession(conversation) {
        calls.push(['delete', conversation]);
      },
    }),
  );
  const { capabilities } = discoverySchema.parse(
    await (await app.request(mounted('/info'))).json(),
  );
  const href = (name: string) => {
    const advertised: Partial<typeof capabilities> = capabilities;
    const capability = advertised[name];
    assert.ok(capability, `capability "${name}" is advertised`);
    return capability.href;
  };

  const archived = await app.request(
    `${href('archive')}/${sessionId}/archive`,
    {
      method: 'POST',
    },
  );
  assert.equal(archived.status, 204);
  const unarchived = await app.request(
    `${href('unarchive')}/${sessionId}/unarchive`,
    { method: 'POST' },
  );
  assert.equal(unarchived.status, 200);
  assert.deepEqual(await unarchived.json(), historyItem);
  const titled = await app.request(`${href('title')}/${sessionId}/title`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Renamed' }),
  });
  assert.equal(titled.status, 204);
  const deleted = await app.request(`${href('delete')}/${sessionId}`, {
    method: 'DELETE',
  });
  assert.equal(deleted.status, 204);

  const conversation = { chatId: sessionId, userId: 'user-1' };
  assert.deepEqual(calls, [
    ['archive', conversation],
    ['unarchive', conversation],
    ['title', conversation, 'Renamed'],
    ['delete', conversation],
  ]);
});

test('GET /zukhruf/v1/history exposes runtime observations', async () => {
  const sessionId = '9d1f5c40-f250-5aa9-8979-2e0ef4fc2c15';
  const observedUsers: string[] = [];
  const runtime = createRuntime({
    async listHistory(userId) {
      observedUsers.push(userId ?? 'missing');
      return [
        {
          chatId: sessionId,
          userId: 'user-1',
          createdAt: 1,
          updatedAt: 2,
          messageCount: 1,
          status: { type: 'active' as const, activeFlags: [] },
        },
      ];
    },
  });
  const app = createApp(runtime);

  const history = await app.request(mounted('/history'));
  assert.equal(history.status, 200);
  assert.equal(z.array(z.unknown()).parse(await history.json()).length, 1);
  assert.deepEqual(observedUsers, ['user-1']);
});

test('HTTP projections bind installed plugins behind the transport boundary', async () => {
  const reader = { read: () => 'ready' };
  const notices: AgentPluginDefinition<typeof reader> = {
    name: 'notices',
    create: () => ({ initialize: async () => reader }),
  };
  const noticesHttp = projectHttp(notices, (plugin) => {
    const publicRoutes = new Hono<HttpEnv>();
    publicRoutes.get('/notice-health', (context) => context.json({ ok: true }));
    const authenticatedRoutes = new Hono<HttpEnv>();
    authenticatedRoutes.get('/notices', (context) =>
      context.json({ notice: plugin.read() }),
    );
    return {
      capabilities: { notices: { path: '/notices' } },
      publicRoutes,
      authenticatedRoutes,
    };
  });
  const runtime = createRuntime({
    plugin(definition) {
      const installed = { definition: notices, running: reader };
      assert.ok(initializedFrom(installed, definition));
      return installed.running;
    },
  });

  const app = createApp(runtime, noticesHttp);
  assert.deepEqual(
    discoverySchema.parse(await (await app.request(mounted('/info'))).json())
      .capabilities.notices,
    { href: mounted('/notices') },
  );
  assert.deepEqual(await (await app.request(mounted('/notices'))).json(), {
    notice: 'ready',
  });
  assert.equal(
    (
      await createUnauthenticatedApp(runtime, noticesHttp).request(
        mounted('/notices'),
      )
    ).status,
    401,
  );
  assert.deepEqual(
    await (
      await createUnauthenticatedApp(runtime, noticesHttp).request(
        mounted('/notice-health'),
      )
    ).json(),
    { ok: true },
  );

  assert.throws(
    () => createApp(createRuntime(), noticesHttp),
    /plugin is not installed/,
  );
  const absent = createApp(createRuntime());
  assert.equal(
    discoverySchema.parse(await (await absent.request(mounted('/info'))).json())
      .capabilities.notices,
    undefined,
  );
  assert.equal((await absent.request(mounted('/notices'))).status, 404);
});

test('HTTP discovery rejects invalid contributed capabilities', () => {
  assert.throws(
    () =>
      http(createRuntime(), {
        project: () => ({
          capabilities: { history: { path: '/other' } },
        }),
      }),
    /duplicate capability "history"/,
  );
  assert.throws(
    () =>
      http(createRuntime(), {
        project: () => ({
          capabilities: { relative: { path: 'relative' } },
        }),
      }),
    /must use an absolute path/,
  );
});

void test.each(['archive', 'unarchive', 'delete', 'title'], (name) =>
  test(`a projection cannot take the built-in capability name "${name}"`, () => {
    assert.throws(
      () =>
        http(createRuntime(), {
          project: () => ({
            capabilities: { [name]: { path: '/session' } },
          }),
        }),
      new RegExp(`duplicate capability "${name}"`),
    );
  }),
);

test('GET /zukhruf/v1/events multiplexes owner changes after every source is ready', async () => {
  const ownSession = '9d1f5c40-f250-5aa9-8979-2e0ef4fc2c15';
  const otherSession = 'e4ee8b3c-9054-5bc1-9d88-a0db1a40f759';
  let subscribed = 0;
  const sourceSignals: AbortSignal[] = [];
  const runtime = createRuntime({
    async subscribeConversationStatus(signal) {
      subscribed++;
      sourceSignals.push(signal);
      return {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'change' as const,
            conversation: { chatId: otherSession, userId: 'user-2' },
            status: { type: 'idle' as const },
          };
          yield {
            type: 'change' as const,
            conversation: { chatId: ownSession, userId: 'user-1' },
            status: { type: 'active' as const, activeFlags: [] },
          };
        },
      };
    },
  });
  const projection: HttpProjection = {
    project: () => ({
      capabilities: {},
      events: async (_userId, signal) => {
        sourceSignals.push(signal);
        return {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'change' as const,
              resource: 'schedule-task',
              id: 'task-1',
            };
          },
        };
      },
    }),
  };
  const app = createApp(runtime, projection);
  const path = mounted('/events');

  const response = await app.request(path);
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get('content-type') ?? '',
    /^text\/event-stream/,
  );
  assert.ok(response.body);
  const received = await response.text();
  assert.equal(subscribed, 1);
  assert.equal(sourceSignals.length, 2);
  assert.equal(
    sourceSignals.every(({ aborted }) => aborted),
    true,
  );
  const events = received.trim().split('\n\n').map(eventIn);
  assert.deepEqual(events[0], { type: 'ready' });
  assert.deepEqual(
    events
      .slice(1)
      .toSorted((a, b) => (a.resource ?? '').localeCompare(b.resource ?? '')),
    [
      {
        type: 'change',
        resource: 'conversation',
        id: ownSession,
        status: { type: 'active', activeFlags: [] },
      },
      { type: 'change', resource: 'schedule-task', id: 'task-1' },
    ],
  );

  const wrongMethod = await app.request(path, { method: 'POST' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
});

test('GET /zukhruf/v1/events publishes ready again after a source reconnects', async () => {
  const runtime = createRuntime({
    async subscribeConversationStatus() {
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'reset' as const };
        },
      };
    },
  });

  const response = await createApp(runtime).request(mounted('/events'));
  const events = (await response.text()).trim().split('\n\n').map(eventIn);
  assert.deepEqual(events, [{ type: 'ready' }, { type: 'ready' }]);
});

test('GET /zukhruf/v1/events tells every cache not to store the owner event stream (#6542)', async () => {
  const runtime = createRuntime({
    async subscribeConversationStatus() {
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'reset' as const };
        },
      };
    },
  });

  const response = await createApp(runtime).request(mounted('/events'));
  await response.text();

  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('GET /zukhruf/v1/events keeps concurrent source frames and heartbeats whole and in source order', async (t) => {
  const clock = createClock();
  clocks.set(t, clock);
  const count = 200;
  const heartbeats = 4;
  const largePayload = 'x'.repeat(70_000);
  const runtime = createRuntime({
    async subscribeConversationStatus() {
      return {
        async *[Symbol.asyncIterator]() {
          for (let index = 0; index < count; index++) {
            yield {
              type: 'change' as const,
              conversation: {
                chatId: `conversation-${index}`,
                userId: 'user-1',
              },
              status: { type: 'idle' as const },
            };
          }
        },
      };
    },
  });
  const projection: HttpProjection = {
    project: () => ({
      capabilities: {},
      events: async () => ({
        async *[Symbol.asyncIterator]() {
          for (let index = 0; index < count; index++) {
            if (index % (count / heartbeats) === count / heartbeats / 2) {
              clock.tick(15_000);
            }
            yield {
              type: 'change' as const,
              resource: 'schedule-task',
              id: `task-${index}`,
              ...(index % 10 === 0 ? { payload: largePayload } : {}),
            };
          }
        },
      }),
    }),
  };

  const response = await createApp(runtime, projection).request(
    mounted('/events'),
  );
  const frames = (await response.text()).split('\n\n');

  assert.equal(frames.pop(), '');
  assert.equal(
    frames.filter((frame) => frame === ': heartbeat').length,
    heartbeats,
  );
  const events = frames
    .filter((frame) => frame !== ': heartbeat')
    .map((frame) => {
      assert.ok(frame.startsWith('data: '), frame.slice(0, 80));
      return eventIn(frame);
    });
  assert.deepEqual(events[0], { type: 'ready' });
  assert.deepEqual(
    events
      .filter(({ resource }) => resource === 'conversation')
      .map(({ id }) => id),
    Array.from({ length: count }, (_, index) => `conversation-${index}`),
  );
  const tasks = events.filter(({ resource }) => resource === 'schedule-task');
  assert.deepEqual(
    tasks.map(({ id }) => id),
    Array.from({ length: count }, (_, index) => `task-${index}`),
  );
  assert.equal(
    tasks.filter(({ payload }) => payload === largePayload).length,
    count / 10,
  );
});
