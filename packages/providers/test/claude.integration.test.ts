import { NoSuchModelError } from '@ai-sdk/provider';
import { Latch, untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';
import { Msw } from '@zukhruf/testing/msw';
import {
  createProviderRegistry,
  generateText,
  isStepCount,
  streamText,
  tool,
} from 'ai';
import { http } from 'msw';
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type TestContext, getTestContext, mock } from 'node:test';
import { z } from 'zod';

import {
  ClaudeAuthError,
  claude,
  createClaude,
} from '@deepagents/providers/claude';

import { TestLocal } from '../src/testing/per-test-local.fixture.ts';

// The tests of this file run at the same time (ADR 0026 of @zukhruf/nx), and
// the provider reads process.env, process.platform, globalThis.fetch and
// @napi-rs/keyring (through @zukhruf/keyring), which the whole process
// shares. A t.mock of one of them reached the tests beside it: a test met the
// fake keychain of another test's home, and the file ran until the runner's
// limit (#6864). Each is replaced once here and reads the fake of the test
// that calls it, a TestLocal, or the real one outside a test and where the
// test set none.
type Keyring = new (
  ...args: ConstructorParameters<typeof import('@napi-rs/keyring').AsyncEntry>
) => object;
const env = new TestLocal<NodeJS.ProcessEnv>();
const platform = new TestLocal<NodeJS.Platform>();
const fetches = new TestLocal<typeof globalThis.fetch>();
const keyrings = new TestLocal<Keyring>();
const real = {
  env: process.env,
  platform: process.platform,
  fetch: globalThis.fetch,
  keyring: (await import('@napi-rs/keyring')).AsyncEntry,
};
Object.defineProperty(process, 'env', {
  get: () => env.get(getTestContext()) ?? real.env,
  configurable: true,
});
Object.defineProperty(process, 'platform', {
  get: () => platform.get(getTestContext()) ?? real.platform,
  configurable: true,
});
globalThis.fetch = (input, init) =>
  (fetches.get(getTestContext()) ?? real.fetch)(input, init);
mock.module('@napi-rs/keyring', {
  exports: {
    AsyncEntry: function AsyncEntry(...args: ConstructorParameters<Keyring>) {
      return new (keyrings.get(getTestContext()) ?? real.keyring)(...args);
    },
  },
});

function jsonBody(init: RequestInit | undefined): unknown {
  return JSON.parse(z.string().parse(init?.body));
}

function fakeEnv(t: TestContext, fake: NodeJS.ProcessEnv) {
  env.set(t, fake);
}

function fakePlatform(t: TestContext, fake: NodeJS.Platform) {
  platform.set(t, fake);
}

function fakeFetch(
  t: TestContext,
  implementation: (url: string, init?: RequestInit) => Promise<Response>,
) {
  const fetch = t.mock.fn((input: string | URL | Request, init?: RequestInit) =>
    implementation(
      input instanceof Request ? input.url : input.toString(),
      init,
    ),
  );
  fetches.set(t, fetch);
  return fetch;
}

function fakeKeyring(t: TestContext, keyring: Keyring) {
  keyrings.set(t, keyring);
}

const messagesRequest = z.looseObject({
  stream: z.boolean().optional(),
  cache_control: z.unknown(),
  system: z.array(z.looseObject({ text: z.string() })),
  tools: z.array(z.looseObject({ name: z.string() })).optional(),
  messages: z.array(
    z.looseObject({
      content: z.array(
        z.looseObject({ type: z.string(), name: z.string().optional() }),
      ),
    }),
  ),
});

const savedLogin = z.looseObject({
  extra: z.unknown(),
  claudeAiOauth: z.looseObject({
    accessToken: z.string(),
    refreshToken: z.string(),
    subscriptionType: z.string(),
  }),
});

function login(accessToken = 'access-a', expiresAt = Date.now() + 3_600_000) {
  return {
    extra: { preserve: true },
    claudeAiOauth: {
      accessToken,
      refreshToken: 'refresh-a',
      expiresAt,
      scopes: ['user:inference', 'user:profile'],
      subscriptionType: 'max',
    },
  };
}

async function localHome(t: TestContext, platform: NodeJS.Platform = 'linux') {
  const directory = await new TemporaryFiles().directory('claude-provider-');
  fakePlatform(t, platform);
  fakeEnv(t, {
    ...process.env,
    CLAUDE_CONFIG_DIR: directory.path,
    CLAUDE_CODE_OAUTH_TOKEN: undefined,
    ANTHROPIC_API_KEY: 'must-not-be-used',
    ANTHROPIC_AUTH_TOKEN: 'must-not-be-used',
    ANTHROPIC_BASE_URL: 'https://must-not-receive-credentials.invalid',
  });
  await writeFile(
    join(directory.path, '.credentials.json'),
    JSON.stringify(login()),
  );
  return directory;
}

/** The error of a request that must fail, to compare whole. */
function rejection(request: Promise<unknown>): Promise<unknown> {
  return request.then(
    () => assert.fail('the request must fail'),
    (error: unknown) => error,
  );
}

function response(text: string, stream = false, toolCall = false) {
  const block = toolCall
    ? {
        type: 'tool_use',
        id: 'call-1',
        name: 'ReadMarker',
        input: { name: 'mcp_untouched' },
      }
    : { type: 'text', text };
  const message = {
    id: 'msg-1',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    content: [block],
    stop_reason: toolCall ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: 12,
      output_tokens: 4,
      cache_read_input_tokens: 2,
      cache_creation_input_tokens: 0,
    },
  };
  if (!stream) return Response.json(message);
  const events = [
    {
      type: 'message_start',
      message: { ...message, content: [], stop_reason: null },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: toolCall
        ? { ...block, input: {} }
        : { type: 'text', text: '' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: toolCall
        ? {
            type: 'input_json_delta',
            partial_json: JSON.stringify(block.input),
          }
        : { type: 'text_delta', text },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: message.stop_reason, stop_sequence: null },
      usage: { output_tokens: 4 },
    },
    { type: 'message_stop' },
  ];
  return new Response(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(''),
    {
      headers: { 'content-type': 'text/event-stream' },
    },
  );
}

void test.each([true, false], (streaming) =>
  test(`native Anthropic ${streaming ? 'streaming' : 'generation'} preserves host tools, caching and follow-up history`, async (t) => {
    await using _home = await localHome(t);
    const requests: z.infer<typeof messagesRequest>[] = [];
    fakeFetch(t, async (url: string, init?: RequestInit) => {
      assert.equal(url, 'https://api.anthropic.com/v1/messages');
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('authorization'), 'Bearer access-a');
      assert.equal(headers.get('x-api-key'), null);
      assert.match(headers.get('anthropic-beta') ?? '', /oauth-2025-04-20/);
      const body = messagesRequest.parse(jsonBody(init));
      requests.push(body);
      return response(
        requests.length === 3 ? 'The marker was blue.' : 'blue',
        body.stream,
        requests.length === 1,
      );
    });
    let executions = 0;
    const registry = createProviderRegistry({ claude });
    const options = {
      model: registry.languageModel('claude:claude-sonnet-4-6'),
      system: 'Keep the caller instructions.',
      prompt: 'Read the marker.',
      tools: {
        ReadMarker: tool({
          inputSchema: z.object({ name: z.string() }),
          execute: async ({ name }) => {
            assert.equal(name, 'mcp_untouched');
            executions++;
            return 'blue';
          },
        }),
      },
      providerOptions: {
        anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } },
      },
      stopWhen: isStepCount(3),
      maxRetries: 0,
    };
    const result = streaming
      ? streamText(options)
      : await generateText(options);
    assert.equal(await result.text, 'blue');
    assert.equal(executions, 1);
    assert.equal((await result.steps).length, 2);
    assert.deepEqual(requests[0].cache_control, {
      type: 'ephemeral',
      ttl: '1h',
    });
    assert.deepEqual(
      requests[0].system.map((part) => part.text),
      [
        "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
        'Keep the caller instructions.',
      ],
    );
    assert.equal(requests[0].tools?.[0].name, 'ReadMarker');
    assert.equal(requests[1].messages[1].content[0].name, 'ReadMarker');
    assert.equal(requests[1].messages[2].content[0].type, 'tool_result');
    const followup = await generateText({
      model: createClaude().languageModel('claude-sonnet-4-6'),
      messages: [
        { role: 'user', content: 'Read the marker.' },
        ...(await result.responseMessages),
        { role: 'user', content: 'What was the marker?' },
      ],
      maxRetries: 0,
    });
    assert.equal(followup.text, 'The marker was blue.');
    assert.equal(followup.usage.outputTokens, 4);
    assert.equal(followup.usage.inputTokenDetails.cacheReadTokens, 2);
    assert.equal(followup.finalStep.response.id, 'msg-1');
    assert.deepEqual(requests[2].cache_control, { type: 'ephemeral' });
    assert.ok(JSON.stringify(requests[2].messages).includes('blue'));
    assert.throws(() => claude.imageModel('unsupported'), NoSuchModelError);
  }),
);

test('authentication is lazy and observes account changes without using API credentials', async (t) => {
  await using home = await localHome(t);
  const model = claude('claude-sonnet-4-6');
  const tokens: (string | null)[] = [];
  fakeFetch(t, async (_url: string, init?: RequestInit) => {
    tokens.push(new Headers(init?.headers).get('authorization'));
    return response('ok');
  });
  await generateText({ model, prompt: 'hello', maxRetries: 0 });
  await writeFile(
    join(home.path, '.credentials.json'),
    JSON.stringify(login('access-b')),
  );
  await generateText({ model, prompt: 'hello', maxRetries: 0 });
  await writeFile(
    join(home.path, '.credentials.json'),
    JSON.stringify({ apiKey: 'wrong' }),
  );
  await assert.rejects(
    generateText({ model, prompt: 'hello', maxRetries: 0 }),
    /claude auth login/,
  );
  assert.deepEqual(tokens, ['Bearer access-a', 'Bearer access-b']);
});

test('a Claude Code OAuth token in the environment authenticates each request instead of an expired stored login', async (t) => {
  await using home = await localHome(t);
  const path = join(home.path, '.credentials.json');
  const stored = JSON.stringify(login('stored', Date.now() - 1000));
  await writeFile(path, stored);
  const requests: { url: string; authorization: string | null }[] = [];
  fakeFetch(t, async (url: string, init?: RequestInit) => {
    requests.push({
      url,
      authorization: new Headers(init?.headers).get('authorization'),
    });
    return response('ok');
  });
  const model = createClaude({
    env: {
      ...process.env,
      CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-setup-token',
    },
  })('claude-sonnet-4-6');
  await generateText({ model, prompt: 'hello', maxRetries: 0 });
  await generateText({ model, prompt: 'hello', maxRetries: 0 });
  assert.deepEqual(requests, [
    {
      url: 'https://api.anthropic.com/v1/messages',
      authorization: 'Bearer sk-ant-oat01-setup-token',
    },
    {
      url: 'https://api.anthropic.com/v1/messages',
      authorization: 'Bearer sk-ant-oat01-setup-token',
    },
  ]);
  assert.equal(await readFile(path, 'utf8'), stored);
});

test('a Claude Code OAuth token in the environment authenticates requests on a machine with no stored login', async (t) => {
  await using home = await localHome(t);
  await rm(join(home.path, '.credentials.json'));
  const requests: { url: string; authorization: string | null }[] = [];
  fakeFetch(t, async (url: string, init?: RequestInit) => {
    requests.push({
      url,
      authorization: new Headers(init?.headers).get('authorization'),
    });
    return response('ok');
  });
  const result = await generateText({
    model: createClaude({
      env: {
        ...process.env,
        CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-setup-token',
      },
    })('claude-sonnet-4-6'),
    prompt: 'hello',
    maxRetries: 0,
  });
  assert.equal(result.text, 'ok');
  assert.deepEqual(requests, [
    {
      url: 'https://api.anthropic.com/v1/messages',
      authorization: 'Bearer sk-ant-oat01-setup-token',
    },
  ]);
});

test('a rejected Claude Code OAuth token fails the request', async (t) => {
  await using home = await localHome(t);
  await rm(join(home.path, '.credentials.json'));
  const requests: { url: string; authorization: string | null }[] = [];
  fakeFetch(t, async (url: string, init?: RequestInit) => {
    requests.push({
      url,
      authorization: new Headers(init?.headers).get('authorization'),
    });
    // Only the status matters here; the body is not load-bearing.
    return new Response('rejected', { status: 401 });
  });
  await assert.rejects(
    generateText({
      model: createClaude({
        env: {
          ...process.env,
          CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-revoked-token',
        },
      })('claude-sonnet-4-6'),
      prompt: 'hello',
      maxRetries: 0,
    }),
    { statusCode: 401 },
  );
  assert.deepEqual(requests, [
    {
      url: 'https://api.anthropic.com/v1/messages',
      authorization: 'Bearer sk-ant-oat01-revoked-token',
    },
  ]);
});

test('an empty Claude Code OAuth token variable uses the stored login', async (t) => {
  await using _home = await localHome(t);
  const tokens: (string | null)[] = [];
  fakeFetch(t, async (_url: string, init?: RequestInit) => {
    tokens.push(new Headers(init?.headers).get('authorization'));
    return response('ok');
  });
  await generateText({
    model: createClaude({
      env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: '' },
    })('claude-sonnet-4-6'),
    prompt: 'hello',
    maxRetries: 0,
  });
  assert.deepEqual(tokens, ['Bearer access-a']);
});

void test.each([true, false], (rotate) =>
  test(`concurrent providers refresh once and preserve native fields when the server ${rotate ? 'rotates' : 'keeps'} the refresh token`, async (t) => {
    await using home = await localHome(t);
    const path = join(home.path, '.credentials.json');
    await writeFile(path, JSON.stringify(login('old', Date.now() + 30_000)));
    let refreshes = 0;
    fakeFetch(t, async (url: string, init?: RequestInit) => {
      if (url.endsWith('/oauth/token')) {
        refreshes++;
        assert.deepEqual(jsonBody(init), {
          grant_type: 'refresh_token',
          refresh_token: 'refresh-a',
          client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
          scope: 'user:inference user:profile',
        });
        return Response.json({
          access_token: 'fresh',
          ...(rotate && { refresh_token: 'rotated' }),
          expires_in: 3600,
        });
      }
      assert.equal(
        new Headers(init?.headers).get('authorization'),
        'Bearer fresh',
      );
      return response('ok');
    });
    await Promise.all(
      [claude, createClaude()].map((provider) =>
        generateText({
          model: provider('claude-sonnet-4-6'),
          prompt: 'hello',
          maxRetries: 0,
        }),
      ),
    );
    const saved = savedLogin.parse(JSON.parse(await readFile(path, 'utf8')));
    assert.equal(refreshes, 1);
    assert.equal(
      saved.claudeAiOauth.refreshToken,
      rotate ? 'rotated' : 'refresh-a',
    );
    assert.equal(saved.claudeAiOauth.subscriptionType, 'max');
    assert.deepEqual(saved.extra, { preserve: true });
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  }),
);

test('refresh cannot overwrite a newer native login', async (t) => {
  await using home = await localHome(t);
  const path = join(home.path, '.credentials.json');
  await writeFile(path, JSON.stringify(login('old', Date.now() - 1000)));
  const newer = JSON.stringify(login('new-login'));
  fakeFetch(t, async (url: string, init?: RequestInit) => {
    if (url.endsWith('/oauth/token')) {
      await writeFile(path, newer);
      return Response.json({
        access_token: 'stale-refresh',
        refresh_token: 'stale',
        expires_in: 3600,
      });
    }
    assert.equal(
      new Headers(init?.headers).get('authorization'),
      'Bearer new-login',
    );
    return response('ok');
  });
  await generateText({
    model: claude('claude-sonnet-4-6'),
    prompt: 'hello',
    maxRetries: 0,
  });
  assert.equal(await readFile(path, 'utf8'), newer);
});

test('macOS uses the configured home keychain first and falls back only when absent', async (t) => {
  await using home = await localHome(t, 'darwin');
  // The binding gives null for a missing item (#7523).
  let password: string | null = JSON.stringify(
    login('keychain', Date.now() - 1000),
  );
  fakeKeyring(
    t,
    class {
      constructor(service: string, account: string) {
        assert.equal(
          service,
          `Claude Code-credentials-${hash('sha256', home.path.normalize('NFC')).slice(0, 8)}`,
        );
        assert.equal(account, process.env.USER);
      }
      async getPassword() {
        return password;
      }
      async setPassword(value: string) {
        password = value;
      }
    },
  );
  const tokens: (string | null)[] = [];
  fakeFetch(t, async (url: string, init?: RequestInit) => {
    if (url.endsWith('/oauth/token'))
      return Response.json({
        access_token: 'keychain-fresh',
        refresh_token: 'rotated',
        expires_in: 3600,
      });
    tokens.push(new Headers(init?.headers).get('authorization'));
    return response('ok');
  });
  await generateText({
    model: claude('claude-sonnet-4-6'),
    prompt: 'hello',
    maxRetries: 0,
  });
  assert.ok(password);
  assert.equal(
    savedLogin.parse(JSON.parse(password)).claudeAiOauth.refreshToken,
    'rotated',
  );
  password = null;
  await generateText({
    model: claude('claude-sonnet-4-6'),
    prompt: 'hello',
    maxRetries: 0,
  });
  password = 'malformed';
  await assert.rejects(
    generateText({
      model: claude('claude-sonnet-4-6'),
      prompt: 'hello',
      maxRetries: 0,
    }),
    /claude auth login/,
  );
  assert.deepEqual(tokens, ['Bearer keychain-fresh', 'Bearer access-a']);
});

test('macOS reads the keychain item of CLAUDE_SECURESTORAGE_CONFIG_DIR and falls back to its credentials file', async (t) => {
  await using storage = await localHome(t, 'darwin');
  await using config = await new TemporaryFiles().directory('claude-provider-');
  fakeEnv(t, {
    ...process.env,
    CLAUDE_SECURESTORAGE_CONFIG_DIR: storage.path,
    CLAUDE_CONFIG_DIR: config.path,
  });
  await writeFile(
    join(config.path, '.credentials.json'),
    JSON.stringify(login('config-folder')),
  );
  const services: string[] = [];
  fakeKeyring(
    t,
    class {
      constructor(service: string) {
        services.push(service);
      }
      async getPassword() {
        return null;
      }
    },
  );
  const tokens: (string | null)[] = [];
  fakeFetch(t, async (_url: string, init?: RequestInit) => {
    tokens.push(new Headers(init?.headers).get('authorization'));
    return response('ok');
  });
  await generateText({
    model: claude('claude-sonnet-4-6'),
    prompt: 'hello',
    maxRetries: 0,
  });
  assert.deepEqual(
    [...new Set(services)],
    [
      `Claude Code-credentials-${hash('sha256', storage.path.normalize('NFC')).slice(0, 8)}`,
    ],
  );
  assert.deepEqual(tokens, ['Bearer access-a']);
});

test('macOS reads the keychain item of account claude-code-user when USER has a character outside [A-Za-z0-9._-]', async (t) => {
  await using _home = await localHome(t, 'darwin');
  fakeEnv(t, { ...process.env, USER: 'first last' });
  const accounts: string[] = [];
  fakeKeyring(
    t,
    class {
      constructor(_service: string, account: string) {
        accounts.push(account);
      }
      async getPassword() {
        return JSON.stringify(login('keychain'));
      }
    },
  );
  const tokens: (string | null)[] = [];
  fakeFetch(t, async (_url: string, init?: RequestInit) => {
    tokens.push(new Headers(init?.headers).get('authorization'));
    return response('ok');
  });
  await generateText({
    model: claude('claude-sonnet-4-6'),
    prompt: 'hello',
    maxRetries: 0,
  });
  assert.deepEqual([...new Set(accounts)], ['claude-code-user']);
  assert.deepEqual(tokens, ['Bearer keychain']);
});

test('refresh failures preserve credentials and hide server response bodies', async (t) => {
  await using home = await localHome(t);
  const path = join(home.path, '.credentials.json');
  const original = JSON.stringify(login('old', Date.now() - 1000));
  await writeFile(path, original);
  fakeFetch(
    t,
    async () => new Response('sensitive-server-detail', { status: 401 }),
  );
  assert.deepStrictEqual(
    await rejection(
      generateText({
        model: claude('claude-sonnet-4-6'),
        prompt: 'hello',
        maxRetries: 0,
      }),
    ),
    new ClaudeAuthError(
      'refresh-token-invalid',
      'The local Claude login expired or was revoked. Run `claude auth login` again.',
    ),
  );
  assert.equal(await readFile(path, 'utf8'), original);
});

test('cancellation reaches the model request', async (t) => {
  await using _home = await localHome(t);
  const controller = new AbortController();
  fakeFetch(t, async (_url: string, init?: RequestInit) => {
    controller.abort();
    init?.signal?.throwIfAborted();
    throw new Error('abort signal was not forwarded');
  });
  await assert.rejects(
    generateText({
      model: claude('claude-sonnet-4-6'),
      prompt: 'hello',
      maxRetries: 0,
      abortSignal: controller.signal,
    }),
    { name: 'AbortError' },
  );
});

test('a request aborted while it refreshes the login saves the rotated tokens for the next request', async (t) => {
  await using home = await localHome(t);
  const path = join(home.path, '.credentials.json');
  await writeFile(path, JSON.stringify(login('old', Date.now() - 1000)));
  const refreshing = new Latch();
  const release = new Latch();
  await using network = new Msw().intercept(
    http.post('https://platform.claude.com/v1/oauth/token', async () => {
      refreshing.open();
      await release.wait();
      return Response.json({
        access_token: 'fresh',
        refresh_token: 'rotated',
        expires_in: 3600,
      });
    }),
    http.post('https://api.anthropic.com/v1/messages', () => response('ok')),
  );
  const controller = new AbortController();
  const aborted = generateText({
    model: claude('claude-sonnet-4-6'),
    prompt: 'hello',
    maxRetries: 0,
    abortSignal: controller.signal,
  });
  try {
    await untilAborted(refreshing.wait(), t.signal);
    controller.abort();
  } finally {
    release.open();
  }
  await assert.rejects(aborted, { name: 'AbortError' });

  const { claudeAiOauth: saved } = savedLogin.parse(
    JSON.parse(await readFile(path, 'utf8')),
  );
  assert.deepStrictEqual(
    { accessToken: saved.accessToken, refreshToken: saved.refreshToken },
    { accessToken: 'fresh', refreshToken: 'rotated' },
  );
  await generateText({
    model: claude('claude-sonnet-4-6'),
    prompt: 'hello',
    maxRetries: 0,
  });
  assert.deepStrictEqual(
    network.requests.map((request) => ({
      url: request.url,
      authorization: request.headers.get('authorization'),
    })),
    [
      {
        url: 'https://platform.claude.com/v1/oauth/token',
        authorization: null,
      },
      {
        url: 'https://api.anthropic.com/v1/messages',
        authorization: 'Bearer fresh',
      },
    ],
  );
});

test('a refresh that answers without the inference scope fails the request and saves the rotated tokens', async (t) => {
  await using home = await localHome(t);
  const path = join(home.path, '.credentials.json');
  await writeFile(path, JSON.stringify(login('old', Date.now() - 1000)));
  await using network = new Msw().intercept(
    http.post('https://platform.claude.com/v1/oauth/token', () =>
      Response.json({
        access_token: 'fresh',
        refresh_token: 'rotated',
        expires_in: 3600,
        scope: 'user:profile',
      }),
    ),
  );
  assert.deepStrictEqual(
    await rejection(
      generateText({
        model: claude('claude-sonnet-4-6'),
        prompt: 'hello',
        maxRetries: 0,
      }),
    ),
    new ClaudeAuthError(
      'not-connected',
      'No usable local Claude login. Run `claude auth login` on this machine.',
    ),
  );

  const saved = savedLogin.parse(JSON.parse(await readFile(path, 'utf8')));
  assert.deepStrictEqual(
    {
      ...saved,
      claudeAiOauth: { ...saved.claudeAiOauth, expiresAt: 'of the clock' },
    },
    {
      extra: { preserve: true },
      claudeAiOauth: {
        accessToken: 'fresh',
        refreshToken: 'rotated',
        expiresAt: 'of the clock',
        scopes: ['user:profile'],
        subscriptionType: 'max',
      },
    },
  );
  assert.deepStrictEqual(
    network.requests.map((request) => request.url),
    ['https://platform.claude.com/v1/oauth/token'],
  );
});

void test.each(
  [
    { name: 'a login that is not JSON', stored: '{' },
    {
      name: 'a login without the inference scope',
      stored: JSON.stringify({
        claudeAiOauth: {
          ...login().claudeAiOauth,
          scopes: ['user:profile'],
        },
      }),
    },
  ],
  ({ name, stored }) =>
    test(`${name} fails the request with not-connected`, async (t) => {
      await using home = await localHome(t);
      await writeFile(join(home.path, '.credentials.json'), stored);
      await using network = new Msw().intercept();

      const error = await rejection(
        generateText({
          model: claude('claude-sonnet-4-6'),
          prompt: 'hello',
          maxRetries: 0,
        }),
      );

      assert.deepStrictEqual(
        error,
        new ClaudeAuthError(
          'not-connected',
          'No usable local Claude login. Run `claude auth login` on this machine.',
        ),
      );
      assert.deepStrictEqual(network.requests, []);
    }),
);

void test.each(['.credentials.json', '.'], (missing) =>
  test(`a home whose ${missing === '.' ? 'folder' : 'login file'} does not exist fails the request with not-connected`, async (t) => {
    await using home = await localHome(t);
    await rm(join(home.path, missing), { recursive: true });
    await using network = new Msw().intercept();

    const error = await rejection(
      generateText({
        model: claude('claude-sonnet-4-6'),
        prompt: 'hello',
        maxRetries: 0,
      }),
    );

    assert.deepStrictEqual(
      error,
      new ClaudeAuthError(
        'not-connected',
        'No usable local Claude login. Run `claude auth login` on this machine.',
      ),
    );
    assert.deepStrictEqual(network.requests, []);
  }),
);

void test.each(
  [
    {
      name: 'refused with status 400',
      code: 'refresh-token-invalid' as const,
      message:
        'The local Claude login expired or was revoked. Run `claude auth login` again.',
      answer: () => Response.json({ error: 'invalid_grant' }, { status: 400 }),
    },
    {
      name: 'refused with status 401',
      code: 'refresh-token-invalid' as const,
      message:
        'The local Claude login expired or was revoked. Run `claude auth login` again.',
      answer: () => Response.json({ error: 'invalid_grant' }, { status: 401 }),
    },
    {
      name: 'answered with status 503',
      code: 'refresh-failed' as const,
      message:
        'Anthropic could not refresh the local Claude login (503). Retry the request.',
      answer: () => new Response('unavailable', { status: 503 }),
    },
    {
      name: 'cut by the network',
      code: 'refresh-failed' as const,
      message:
        'Could not reach Anthropic to refresh the local Claude login. Retry the request.',
      answer: () => Response.error(),
    },
    {
      name: 'answered with a body that is not JSON',
      code: 'invalid-token-response' as const,
      message:
        'Anthropic returned an invalid token refresh response. Try again later.',
      answer: () => new Response('<html>'),
    },
    {
      name: 'answered without a lifetime',
      code: 'invalid-token-response' as const,
      message:
        'Anthropic returned an invalid token refresh response. Try again later.',
      answer: () => Response.json({ access_token: 'fresh' }),
    },
  ],
  ({ name, code, message, answer }) =>
    test(`a refresh ${name} fails the request with ${code} and keeps the stored login`, async (t) => {
      await using home = await localHome(t);
      const path = join(home.path, '.credentials.json');
      const original = JSON.stringify(login('old', Date.now() - 1000));
      await writeFile(path, original);
      await using _network = new Msw().intercept(
        http.post('https://platform.claude.com/v1/oauth/token', answer),
      );

      const error = await rejection(
        generateText({
          model: claude('claude-sonnet-4-6'),
          prompt: 'hello',
          maxRetries: 0,
        }),
      );

      assert.deepStrictEqual(error, new ClaudeAuthError(code, message));
      assert.equal(await readFile(path, 'utf8'), original);
    }),
);

test('a login that changes during each refresh fails the request with refresh-failed', async (t) => {
  await using home = await localHome(t);
  const path = join(home.path, '.credentials.json');
  await writeFile(path, JSON.stringify(login('old', Date.now() - 1000)));
  let refreshes = 0;
  await using _network = new Msw().intercept(
    http.post('https://platform.claude.com/v1/oauth/token', async () => {
      refreshes++;
      await writeFile(
        path,
        JSON.stringify(login(`changed-${refreshes}`, Date.now() - 1000)),
      );
      return Response.json({ access_token: 'fresh', expires_in: 3600 });
    }),
  );

  const error = await rejection(
    generateText({
      model: claude('claude-sonnet-4-6'),
      prompt: 'hello',
      maxRetries: 0,
    }),
  );

  assert.deepStrictEqual(
    error,
    new ClaudeAuthError(
      'refresh-failed',
      'The local Claude login changed repeatedly during refresh. Retry the request.',
    ),
  );
  assert.equal(refreshes, 3);
});

test('a request aborted during the last refresh of a login that keeps changing rejects with its abort', async (t) => {
  await using home = await localHome(t);
  const path = join(home.path, '.credentials.json');
  await writeFile(path, JSON.stringify(login('old', Date.now() - 1000)));
  const controller = new AbortController();
  let refreshes = 0;
  await using _network = new Msw().intercept(
    http.post('https://platform.claude.com/v1/oauth/token', async () => {
      refreshes++;
      await writeFile(
        path,
        JSON.stringify(login(`changed-${refreshes}`, Date.now() - 1000)),
      );
      if (refreshes === 3) controller.abort();
      return Response.json({ access_token: 'fresh', expires_in: 3600 });
    }),
  );

  await assert.rejects(
    generateText({
      model: claude('claude-sonnet-4-6'),
      prompt: 'hello',
      maxRetries: 0,
      abortSignal: controller.signal,
    }),
    { name: 'AbortError' },
  );
  assert.equal(refreshes, 3);
});

test('a request aborted while its refresh answers without the inference scope rejects with its abort', async (t) => {
  await using home = await localHome(t);
  const path = join(home.path, '.credentials.json');
  await writeFile(path, JSON.stringify(login('old', Date.now() - 1000)));
  const controller = new AbortController();
  await using _network = new Msw().intercept(
    http.post('https://platform.claude.com/v1/oauth/token', () => {
      controller.abort();
      return Response.json({
        access_token: 'fresh',
        refresh_token: 'rotated',
        expires_in: 3600,
        scope: 'user:profile',
      });
    }),
  );

  await assert.rejects(
    generateText({
      model: claude('claude-sonnet-4-6'),
      prompt: 'hello',
      maxRetries: 0,
      abortSignal: controller.signal,
    }),
    { name: 'AbortError' },
  );
  const saved = savedLogin.parse(JSON.parse(await readFile(path, 'utf8')));
  assert.equal(saved.claudeAiOauth.refreshToken, 'rotated');
});

test('a request aborted while its refresh fails rejects with its abort', async (t) => {
  await using home = await localHome(t);
  const path = join(home.path, '.credentials.json');
  const original = JSON.stringify(login('old', Date.now() - 1000));
  await writeFile(path, original);
  const refreshing = new Latch();
  const release = new Latch();
  await using _network = new Msw().intercept(
    http.post('https://platform.claude.com/v1/oauth/token', async () => {
      refreshing.open();
      await release.wait();
      return new Response(null, { status: 503 });
    }),
  );
  const controller = new AbortController();
  const aborted = generateText({
    model: claude('claude-sonnet-4-6'),
    prompt: 'hello',
    maxRetries: 0,
    abortSignal: controller.signal,
  });
  try {
    await untilAborted(refreshing.wait(), t.signal);
    controller.abort();
  } finally {
    release.open();
  }
  await assert.rejects(aborted, { name: 'AbortError' });
  assert.equal(await readFile(path, 'utf8'), original);
});

test('a request aborted while another request refreshes the login stops waiting for that refresh', async (t) => {
  await using home = await new TemporaryFiles().directory('claude-provider-');
  fakePlatform(t, 'linux');
  fakeEnv(t, {
    ...process.env,
    CLAUDE_CONFIG_DIR: home.path,
    CLAUDE_CODE_OAUTH_TOKEN: undefined,
    ANTHROPIC_API_KEY: 'must-not-be-used',
    ANTHROPIC_AUTH_TOKEN: 'must-not-be-used',
    ANTHROPIC_BASE_URL: 'https://must-not-receive-credentials.invalid',
  });
  const path = join(home.path, '.credentials.json');
  await writeFile(path, JSON.stringify(login('old', Date.now() - 1000)));
  const refreshing: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  let refreshes = 0;
  fakeFetch(t, async (url: string) => {
    if (url.endsWith('/oauth/token')) {
      refreshes++;
      refreshing.resolve();
      await release.promise;
      return Response.json({ access_token: 'fresh', expires_in: 3600 });
    }
    return response('ok');
  });

  const refreshingRequest = generateText({
    model: claude('claude-sonnet-4-6'),
    prompt: 'hello',
    maxRetries: 0,
  });
  try {
    await refreshing.promise;
    const controller = new AbortController();
    const waitingRequest = generateText({
      model: claude('claude-sonnet-4-6'),
      prompt: 'hello',
      maxRetries: 0,
      abortSignal: controller.signal,
    });
    // The request listens to its signal only while it waits for the refresh:
    // it has read the login, and it has sent nothing yet.
    await waitFor(
      () =>
        assert.notEqual(
          getEventListeners(controller.signal, 'abort').length,
          0,
        ),
      { signal: t.signal },
    );
    controller.abort();
    await untilAborted(
      assert.rejects(waitingRequest, { name: 'AbortError' }),
      t.signal,
    );
  } finally {
    release.resolve();
    // The refresh writes into the home; let it finish before the home goes.
    await Promise.allSettled([refreshingRequest]);
  }

  assert.equal((await refreshingRequest).text, 'ok');
  assert.equal(refreshes, 1);
  const saved = savedLogin.parse(JSON.parse(await readFile(path, 'utf8')));
  assert.equal(saved.claudeAiOauth.accessToken, 'fresh');
});
