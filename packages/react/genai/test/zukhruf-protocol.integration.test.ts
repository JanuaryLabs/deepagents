// @vitest-environment node
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { TemporaryFiles } from '@zukhruf/fs';
import { waitFor } from '@zukhruf/testing/async';
import {
  APICallError,
  type UIMessage,
  type UIMessageChunk,
  simulateReadableStream,
} from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { Window } from 'happy-dom';
import { Hono } from 'hono';
import assert from 'node:assert/strict';
import { StrictMode, act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { test, vi } from 'vitest';
import { z } from 'zod';

import { VirtualSandboxEnvironment } from '@deepagents/context';
import {
  type AgentHistoryItem,
  AgentRuntime,
  type ChildProgress,
  EmbeddedAgentStorage,
  type SessionRead,
  defineAgent,
  defineSandbox,
  defineStack,
  defineTool,
} from '@deepagents/experimental/zukhruf';
import { type HttpEnv, http } from '@deepagents/experimental/zukhruf/http';
import {
  AgentProvider,
  TurnRefusedError,
  ZukhrufChatTransport,
  type ZukhrufChildProgress,
  type ZukhrufHistoryItem,
  type ZukhrufSession,
  useAgentMessages,
  useAgentStatus,
} from '@deepagents/react-genai';

// Each test starts a runtime on SQLite and runs real turns.
vi.setConfig({ testTimeout: 30_000 });

const MOUNT = '/chosen/by-host';
const USER_HEADER = 'x-test-user';
const USER = 'user-1';
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const sessionStatusSchema = z.looseObject({
  status: z.looseObject({ type: z.string() }),
});

type Fetch = typeof globalThis.fetch;

function finished(chunks: LanguageModelV4StreamPart[]) {
  return { stream: simulateReadableStream({ chunks }) };
}

function answering() {
  return new MockLanguageModelV4({
    doStream: async () =>
      finished([
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: 'the answer' },
        { type: 'text-end', id: 'text-1' },
        { type: 'finish', finishReason: { unified: 'stop', raw: '' }, usage },
      ]),
  });
}

/** Streams "partial answer ", then holds the call open until it is aborted. */
function partialThenHold() {
  return new MockLanguageModelV4({
    doStream: async ({ abortSignal }) => ({
      stream: new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] });
          controller.enqueue({ type: 'text-start', id: 'text-1' });
          controller.enqueue({
            type: 'text-delta',
            id: 'text-1',
            delta: 'partial answer ',
          });
          abortSignal?.addEventListener(
            'abort',
            () => controller.error(abortSignal.reason),
            { once: true },
          );
        },
      }),
    }),
  });
}

function askingApproval() {
  return new MockLanguageModelV4({
    doStream: async () =>
      finished([
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: 'sending ' },
        { type: 'text-end', id: 'text-1' },
        {
          type: 'tool-call',
          toolCallId: 'call-1',
          toolName: 'sendEmail',
          input: JSON.stringify({ to: 'a@b.c' }),
        },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: '' },
          usage,
        },
      ]),
  });
}

async function serve(
  resources: AsyncDisposableStack,
  model: MockLanguageModelV4,
  { approval = false } = {},
) {
  const directory = resources.use(
    await new TemporaryFiles().directory('react-genai-zukhruf-'),
  );
  const storage = resources.use(
    await EmbeddedAgentStorage.open({ directory: directory.path }),
  );
  const host = resources.use(
    await new AgentRuntime(
      defineAgent({
        name: 'root',
        instructions: [],
        model,
        sandbox: defineSandbox(new VirtualSandboxEnvironment()),
        ...(approval
          ? {
              tools: {
                sendEmail: defineTool({
                  description: 'Send an email',
                  inputSchema: z.object({ to: z.string() }),
                  execute: async ({ to }) => `sent:${to}`,
                }),
              },
              toolApproval: { sendEmail: 'user-approval' as const },
            }
          : {}),
      }),
    ).initialize(defineStack(async () => ({ storage }))),
  );
  resources.use(await host.work());
  const app = new Hono<HttpEnv>();
  app.use(`${MOUNT}/*`, (context, next) => {
    const userId = context.req.header(USER_HEADER);
    if (userId) context.set('userId', userId);
    return next();
  });
  app.route(MOUNT, http(host));
  return { app, host };
}

function asUser(app: Hono<HttpEnv>, userId: string): Fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set(USER_HEADER, userId);
    return Promise.resolve(app.request(input, { ...init, headers }));
  };
}

async function discover(app: Hono<HttpEnv>, userId = USER) {
  const request = asUser(app, userId);
  const transport = await ZukhrufChatTransport.discover(`${MOUNT}/info`, {
    fetch: request,
  });
  return { transport, request };
}

function drain(stream: ReadableStream<UIMessageChunk>) {
  return Array.fromAsync(stream);
}

/** Reads the stream until its text deltas hold `text`, then cancels it. */
async function streamedText(
  stream: ReadableStream<UIMessageChunk>,
  text: string,
) {
  let deltas = '';
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') deltas += chunk.delta;
    if (deltas.includes(text)) break;
  }
  return deltas;
}

function ask(
  transport: ZukhrufChatTransport,
  chatId: string,
  text: string,
  messageId = crypto.randomUUID(),
) {
  return transport.sendMessages({
    trigger: 'submit-message',
    chatId,
    messageId: undefined,
    abortSignal: undefined,
    messages: [
      { id: messageId, role: 'user', parts: [{ type: 'text', text }] },
    ],
  });
}

/** The session's status as the server reads it, past the transport. */
function sessionStatus(
  app: Hono<HttpEnv>,
  chatId: string,
  type: string,
  signal: AbortSignal,
) {
  return waitFor(
    async () => {
      const response = await asUser(app, USER)(`${MOUNT}/session/${chatId}`);
      assert.equal(
        sessionStatusSchema.parse(await response.json()).status.type,
        type,
      );
    },
    { signal },
  );
}

async function post(request: Fetch, url: string) {
  const response = await request(url, { method: 'POST' });
  assert.equal(response.status, 204, await response.clone().text());
}

function texts(messages: readonly UIMessage[]) {
  return messages.map(({ role, parts }) => ({
    role,
    parts: parts.flatMap((part) =>
      part.type === 'text'
        ? [`text:${part.text}`]
        : part.type.startsWith('tool-') && 'state' in part
          ? [`${part.type}:${part.state}`]
          : [],
    ),
  }));
}

test('discover reads the chat, history and events hrefs under the host mount, and the archive, unarchive, delete and title actions', async () => {
  await using resources = new AsyncDisposableStack();
  const { app } = await serve(resources, answering());

  const { transport } = await discover(app);

  assert.deepStrictEqual(transport.capabilities, {
    history: { href: `${MOUNT}/history` },
    chat: { href: `${MOUNT}/session` },
    events: { href: `${MOUNT}/events` },
    archive: { href: `${MOUNT}/session` },
    unarchive: { href: `${MOUNT}/session` },
    delete: { href: `${MOUNT}/session` },
    title: { href: `${MOUNT}/session` },
  });
});

test('history lists the user conversations with their status, title, preview and counts', async ({
  signal,
}) => {
  await using resources = new AsyncDisposableStack();
  const { app, host } = await serve(resources, answering());
  const { transport, request } = await discover(app);
  const titled = crypto.randomUUID();
  const untitled = crypto.randomUUID();
  await drain(await ask(transport, titled, 'First question'));
  await drain(await ask(transport, untitled, 'Second question'));
  await sessionStatus(app, titled, 'idle', signal);
  await sessionStatus(app, untitled, 'idle', signal);
  const title = transport.capabilities.title;
  assert.ok(title);
  const response = await request(`${title.href}/${titled}/title`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Named' }),
  });
  assert.equal(response.status, 204);

  const history = await transport.history();

  assert.deepStrictEqual(
    history
      .map(({ chatId, userId, title, preview, messageCount, status }) => ({
        chatId,
        userId,
        title,
        preview,
        messageCount,
        status,
      }))
      .toSorted((a, b) => a.chatId.localeCompare(b.chatId)),
    [
      {
        chatId: titled,
        userId: USER,
        title: 'Named',
        preview: 'First question',
        messageCount: 2,
        status: { type: 'idle' },
      },
      {
        chatId: untitled,
        userId: USER,
        title: undefined,
        preview: 'Second question',
        messageCount: 2,
        status: { type: 'idle' },
      },
    ].toSorted((a, b) => a.chatId.localeCompare(b.chatId)),
  );
  assert.deepStrictEqual(
    history.map(({ createdAt, updatedAt }) => [
      typeof createdAt,
      typeof updatedAt,
    ]),
    [
      ['number', 'number'],
      ['number', 'number'],
    ],
  );
  assert.deepStrictEqual(
    history,
    (await host.listHistory(USER)).map(
      (item: AgentHistoryItem): ZukhrufHistoryItem => item,
    ),
  );
});

test('history leaves out another user conversations', async ({ signal }) => {
  await using resources = new AsyncDisposableStack();
  const { app } = await serve(resources, answering());
  const { transport: mine } = await discover(app, USER);
  const { transport: theirs } = await discover(app, 'user-2');
  const myChat = crypto.randomUUID();
  const theirChat = crypto.randomUUID();
  await drain(await ask(mine, myChat, 'Mine'));
  await drain(await ask(theirs, theirChat, 'Theirs'));
  await sessionStatus(app, myChat, 'idle', signal);

  const [myHistory, theirHistory] = await Promise.all([
    mine.history(),
    theirs.history(),
  ]);

  assert.deepStrictEqual(
    {
      mine: myHistory.map(({ chatId }) => chatId),
      theirs: theirHistory.map(({ chatId }) => chatId),
    },
    { mine: [myChat], theirs: [theirChat] },
  );
});

test('history({ archived: true }) lists only the archived conversations, each with archivedAt', async ({
  signal,
}) => {
  await using resources = new AsyncDisposableStack();
  const { app } = await serve(resources, answering());
  const { transport, request } = await discover(app);
  const archived = crypto.randomUUID();
  const kept = crypto.randomUUID();
  await drain(await ask(transport, archived, 'Archive me'));
  await drain(await ask(transport, kept, 'Keep me'));
  await sessionStatus(app, archived, 'idle', signal);
  await sessionStatus(app, kept, 'idle', signal);
  const archive = transport.capabilities.archive;
  assert.ok(archive);
  await post(request, `${archive.href}/${archived}/archive`);

  const [archivedList, activeList] = await Promise.all([
    transport.history({ archived: true }),
    transport.history(),
  ]);

  assert.deepStrictEqual(
    {
      archived: archivedList.map(({ chatId, archivedAt }) => ({
        chatId,
        archivedAt: typeof archivedAt,
      })),
      active: activeList.map(({ chatId, archivedAt }) => ({
        chatId,
        archivedAt: typeof archivedAt,
      })),
    },
    {
      archived: [{ chatId: archived, archivedAt: 'number' }],
      active: [{ chatId: kept, archivedAt: 'undefined' }],
    },
  );
});

test('open returns a finished conversation, its messages validated, with resume false', async ({
  signal,
}) => {
  await using resources = new AsyncDisposableStack();
  const { app, host } = await serve(resources, answering());
  const { transport } = await discover(app);
  const chatId = crypto.randomUUID();
  const question = crypto.randomUUID();
  await drain(await ask(transport, chatId, 'What is it?', question));
  await sessionStatus(app, chatId, 'idle', signal);

  const session = await transport.open(chatId);

  assert.ok(session);
  assert.deepStrictEqual(
    {
      messages: texts(session.messages),
      resume: session.resume,
      turns: session.turns.map(({ status, messageIds }) => ({
        status,
        messageIds,
      })),
      archivedAt: session.archivedAt,
    },
    {
      messages: [
        { role: 'user', parts: ['text:What is it?'] },
        { role: 'assistant', parts: ['text:the answer'] },
      ],
      resume: false,
      turns: [
        {
          status: 'completed',
          messageIds: session.messages.map(({ id }) => id),
        },
      ],
      archivedAt: undefined,
    },
  );
  assert.equal(session.messages[0]?.id, question);
  const read = await host.observe({ chatId, userId: USER }).read();
  assert.deepStrictEqual(
    { messages: session.messages, turns: session.turns },
    { messages: read.messages, turns: read.turns },
  );
});

test('open reports resume while a turn still runs, and the chat reconnects to its stream', async ({
  signal,
}) => {
  await using resources = new AsyncDisposableStack();
  const { app } = await serve(resources, partialThenHold());
  const { transport } = await discover(app);
  const chatId = crypto.randomUUID();
  const sent = await ask(transport, chatId, 'Hold on');
  await sent.cancel();
  await sessionStatus(app, chatId, 'active', signal);

  try {
    const session = await transport.open(chatId);
    const reconnected = await transport.reconnectToStream({ chatId });

    assert.equal(session?.resume, true);
    assert.ok(reconnected);
    assert.equal(
      await streamedText(reconnected, 'partial answer '),
      'partial answer ',
    );
  } finally {
    await transport.cancel(chatId);
    await sessionStatus(app, chatId, 'idle', signal);
  }
});

test('open of a conversation waiting on approval resumes, and the replayed answer keeps its parts once', async ({
  signal,
}) => {
  await using resources = new AsyncDisposableStack();
  const { app } = await serve(resources, askingApproval(), {
    approval: true,
  });
  const { transport, request } = await discover(app);
  const chatId = crypto.randomUUID();
  await drain(await ask(transport, chatId, 'Send the email'));
  await waitFor(
    async () => {
      const response = await request(`${MOUNT}/session/${chatId}`);
      assert.deepEqual(
        z
          .looseObject({ status: z.looseObject({ activeFlags: z.unknown() }) })
          .parse(await response.json()).status.activeFlags,
        ['waitingOnApproval'],
      );
    },
    { signal },
  );
  const session = await transport.open(chatId);
  assert.ok(session);
  const replays: Promise<string>[] = [];
  const replaying = new ZukhrufChatTransport({
    capabilities: transport.capabilities,
    fetch: async (input, init) => {
      const response = await request(input, init);
      if (String(input).endsWith('/stream')) {
        replays.push(response.clone().text());
      }
      return response;
    },
  });

  const window = new Window();
  const globals = {
    window,
    document: window.document,
    sessionStorage: window.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const seen: { status: string; messages: UIMessage[] } = {
    status: '',
    messages: [],
  };
  function Observe() {
    seen.messages = useAgentMessages().messages;
    seen.status = useAgentStatus().status;
    return null;
  }
  const root = createRoot(
    document.body.appendChild(document.createElement('div')),
  );
  try {
    await act(async () => {
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(AgentProvider, {
            chatId,
            transport: replaying,
            initialMessages: session.messages,
            resume: session.resume,
            onResetChat() {},
            children: createElement(Observe),
          }),
        ),
      );
    });
    await waitFor(() => assert.notEqual(replays.length, 0), { signal });
    await act(async () => {
      await Promise.all(replays);
    });
    await waitFor(() => assert.equal(seen.status, 'ready'), { signal });

    assert.deepStrictEqual(
      { resume: session.resume, messages: texts(seen.messages) },
      {
        resume: true,
        messages: [
          { role: 'user', parts: ['text:Send the email'] },
          {
            role: 'assistant',
            parts: ['text:sending ', 'tool-sendEmail:approval-requested'],
          },
        ],
      },
    );
  } finally {
    await act(async () => root.unmount());
    await window.happyDOM.close();
    for (const key of Object.keys(globals)) {
      const descriptor = previous[key];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('open of an archived conversation carries archivedAt and resume false', async ({
  signal,
}) => {
  await using resources = new AsyncDisposableStack();
  const { app } = await serve(resources, answering());
  const { transport, request } = await discover(app);
  const chatId = crypto.randomUUID();
  await drain(await ask(transport, chatId, 'Archive me'));
  await sessionStatus(app, chatId, 'idle', signal);
  const archive = transport.capabilities.archive;
  assert.ok(archive);
  await post(request, `${archive.href}/${chatId}/archive`);

  const session = await transport.open(chatId);

  assert.deepStrictEqual(
    { resume: session?.resume, archivedAt: typeof session?.archivedAt },
    { resume: false, archivedAt: 'number' },
  );
});

test('open of a session with no visible message returns an empty list', async () => {
  await using resources = new AsyncDisposableStack();
  const { app, host } = await serve(resources, answering());
  const { transport } = await discover(app);
  const chatId = crypto.randomUUID();
  await host.createSession({ chatId, userId: USER });

  const session = await transport.open(chatId);

  assert.deepStrictEqual(session, { messages: [], resume: false, turns: [] });
});

test('open lists an interrupted turn after Stop, with its message ids', async ({
  signal,
}) => {
  await using resources = new AsyncDisposableStack();
  const { app } = await serve(resources, partialThenHold());
  const { transport } = await discover(app);
  const chatId = crypto.randomUUID();
  const question = crypto.randomUUID();
  const sent = await ask(transport, chatId, 'Hold on', question);
  try {
    assert.equal(
      await streamedText(sent, 'partial answer '),
      'partial answer ',
    );
  } finally {
    await transport.cancel(chatId);
    await sessionStatus(app, chatId, 'idle', signal);
  }

  const session = await transport.open(chatId);

  assert.ok(session);
  assert.deepStrictEqual(
    {
      messages: texts(session.messages),
      turns: session.turns.map(({ status, messageIds }) => ({
        status,
        messageIds,
      })),
    },
    {
      messages: [
        { role: 'user', parts: ['text:Hold on'] },
        { role: 'assistant', parts: ['text:partial answer '] },
      ],
      turns: [
        {
          status: 'interrupted',
          messageIds: [question, session.messages[1]?.id],
        },
      ],
    },
  );
});

test('open of an unknown chat id resolves undefined', async () => {
  await using resources = new AsyncDisposableStack();
  const { app } = await serve(resources, answering());
  const { transport } = await discover(app);

  assert.equal(await transport.open(crypto.randomUUID()), undefined);
});

test('open rejects a 404 that is not zukhruf/session-not-found, such as a wrong chat href', async () => {
  await using resources = new AsyncDisposableStack();
  const { app } = await serve(resources, answering());
  const { transport: discovered } = await discover(app);
  const transport = new ZukhrufChatTransport({
    capabilities: {
      ...discovered.capabilities,
      chat: { href: `${MOUNT}/sessions` },
    },
    fetch: asUser(app, USER),
  });

  const error = await transport.open(crypto.randomUUID()).then(
    () => undefined,
    (reason: unknown) => reason,
  );

  assert.ok(APICallError.isInstance(error));
  assert.equal(error.statusCode, 404);
});

test('a refused read rejects history with the AI SDK APICallError, its status and its body', async () => {
  await using resources = new AsyncDisposableStack();
  const { app } = await serve(resources, answering());
  const {
    transport: { capabilities },
  } = await discover(app);
  const anonymous = new ZukhrufChatTransport({
    capabilities,
    fetch: (input, init) => Promise.resolve(app.request(input, init)),
  });

  const error = await anonymous.history().then(
    () => undefined,
    (reason: unknown) => reason,
  );

  assert.ok(APICallError.isInstance(error));
  assert.deepStrictEqual(
    {
      statusCode: error.statusCode,
      url: error.url,
      cause: z
        .looseObject({ cause: z.looseObject({ code: z.string() }) })
        .parse(JSON.parse(error.responseBody ?? '')).cause.code,
    },
    {
      statusCode: 401,
      url: `${MOUNT}/history`,
      cause: 'api/unauthenticated',
    },
  );
});

test('history and open stop when their signal aborts', async () => {
  await using resources = new AsyncDisposableStack();
  const { app } = await serve(resources, answering());
  const {
    transport: { capabilities },
  } = await discover(app);
  const transport = new ZukhrufChatTransport({
    capabilities,
    fetch: (input, init) => {
      init?.signal?.throwIfAborted();
      return asUser(app, USER)(input, init);
    },
  });
  const reason = new Error('left the page');

  const [history, open] = await Promise.allSettled([
    transport.history({ signal: AbortSignal.abort(reason) }),
    transport.open(crypto.randomUUID(), {
      signal: AbortSignal.abort(reason),
    }),
  ]);

  assert.deepStrictEqual(
    { history, open },
    {
      history: { status: 'rejected', reason },
      open: { status: 'rejected', reason },
    },
  );
});

test('the server types fit the client types without a cast', async ({
  signal,
}) => {
  await using resources = new AsyncDisposableStack();
  const { app, host } = await serve(resources, answering());
  const { transport } = await discover(app);
  const chatId = crypto.randomUUID();
  await drain(await ask(transport, chatId, 'Typed'));
  await sessionStatus(app, chatId, 'idle', signal);
  const item = (served: AgentHistoryItem): ZukhrufHistoryItem => served;
  const child = (served: ChildProgress): ZukhrufChildProgress => served;
  const session = (
    served: Omit<SessionRead, 'status'>,
  ): Omit<ZukhrufSession, 'resume'> => served;
  const [served] = await host.listHistory(USER);
  assert.ok(served);
  const { status, ...read } = await host
    .observe({ chatId, userId: USER })
    .read();
  const opened = await transport.open(chatId);
  assert.ok(opened);
  const { resume, ...wire } = opened;

  assert.deepStrictEqual(
    {
      item: item(served),
      children: served.children?.map(child),
      session: session(read),
      status,
      resume,
    },
    {
      item: (await transport.history())[0],
      children: [],
      session: wire,
      status: { type: 'idle' },
      resume: false,
    },
  );
});

test('a turn the real http() refuses throws TurnRefusedError, its cause the APICallError with the status and the body (#6509)', async () => {
  await using resources = new AsyncDisposableStack();
  const { app } = await serve(resources, answering());
  const { transport } = await discover(app);
  const chatId = crypto.randomUUID();

  const error = await ask(transport, chatId, 'hello\u0000world').then(
    () => undefined,
    (reason: unknown) => reason,
  );

  assert.ok(TurnRefusedError.isInstance(error), String(error));
  assert.ok(APICallError.isInstance(error.cause));
  assert.deepStrictEqual(
    {
      statusCode: error.cause.statusCode,
      url: error.cause.url,
      code: z
        .looseObject({ cause: z.looseObject({ code: z.string() }) })
        .parse(JSON.parse(error.cause.responseBody ?? '')).cause.code,
    },
    {
      statusCode: 400,
      url: `${MOUNT}/session/${chatId}`,
      code: 'api/validation-failed',
    },
  );
  assert.ok(
    (await drain(await ask(transport, chatId, 'hello world'))).length > 0,
  );
});
