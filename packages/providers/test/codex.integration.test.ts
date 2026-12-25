import { NoSuchModelError } from '@ai-sdk/provider';
import { Latch, untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';
import { Msw } from '@zukhruf/testing/msw';
import {
  createProviderRegistry,
  defaultSettingsMiddleware,
  generateText,
  isStepCount,
  streamText,
  tool,
  wrapProvider,
} from 'ai';
import { http } from 'msw';
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { getEventListeners } from 'node:events';
import {
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { type TestContext, getTestContext, mock } from 'node:test';
import { z } from 'zod';

import {
  CodexAuthError,
  codex,
  createCodex,
} from '@deepagents/providers/codex';

import { TestLocal } from '../src/testing/per-test-local.fixture.ts';

// The tests of this file run at the same time (ADR 0026 of @zukhruf/nx), and
// the provider reads process.env, globalThis.fetch and @napi-rs/keyring
// (through @zukhruf/keyring), which the whole process shares. A t.mock of one
// of them reached the tests beside it: one test's restore put its neighbour on
// the real fetch with the real ~/.codex login, which sent a request to
// chatgpt.com, and the file ran until the runner's limit (#6864). Each is
// replaced once here and reads the fake of the test that calls it, a
// TestLocal, or the real one outside a test and where the test set none.
type Keyring = new (
  ...args: ConstructorParameters<typeof import('@napi-rs/keyring').AsyncEntry>
) => object;
const env = new TestLocal<NodeJS.ProcessEnv>();
const fetches = new TestLocal<typeof globalThis.fetch>();
const keyrings = new TestLocal<Keyring>();
const real = {
  env: process.env,
  fetch: globalThis.fetch,
  keyring: (await import('@napi-rs/keyring')).AsyncEntry,
};
Object.defineProperty(process, 'env', {
  get: () => env.get(getTestContext()) ?? real.env,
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

const responsesRequest = z.record(z.string(), z.unknown());

const savedLogin = z.looseObject({
  extra: z.unknown(),
  tokens: z.looseObject({
    access_token: z.string(),
    refresh_token: z.string(),
    id_token: z.string(),
    account_id: z.string(),
  }),
});

/** Responses API `input` items; message items may omit `type`. */
const responsesInput = z.array(z.looseObject({ type: z.string().optional() }));

function accessToken(expiresAt = Date.now() + 3_600_000) {
  return `header.${Buffer.from(JSON.stringify({ exp: expiresAt / 1000 })).toString('base64url')}.signature`;
}

function login(accountId = 'account-a', expiresAt?: number) {
  return {
    auth_mode: 'chatgpt',
    last_refresh: 'original',
    extra: { preserve: true },
    tokens: {
      access_token: accessToken(expiresAt),
      refresh_token: `refresh-${accountId}`,
      id_token: 'original-id-token',
      account_id: accountId,
    },
  };
}

async function localHome(t: TestContext) {
  const directory = await new TemporaryFiles().directory('chatgpt-provider-');
  fakeEnv(t, {
    ...process.env,
    CODEX_HOME: directory.path,
    OPENAI_API_KEY: 'must-not-be-used',
  });
  await writeFile(join(directory.path, 'auth.json'), JSON.stringify(login()));
  return directory;
}

/** The error of a request that must fail, to compare whole. */
function rejection(request: Promise<unknown>): Promise<unknown> {
  return request.then(
    () => assert.fail('the request must fail'),
    (error: unknown) => error,
  );
}

function response(text: string, toolCall = false) {
  const item = toolCall
    ? {
        type: 'function_call',
        id: 'item-call',
        call_id: 'call-1',
        name: 'read_marker',
        arguments: '',
      }
    : { type: 'message', id: 'message-1' };
  const events = [
    {
      type: 'response.created',
      response: {
        id: 'response-1',
        created_at: 1_700_000_000,
        model: 'gpt-5.5',
      },
    },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'reasoning', id: 'reasoning-1' },
    },
    {
      type: 'response.reasoning_summary_part.added',
      item_id: 'reasoning-1',
      summary_index: 0,
    },
    {
      type: 'response.reasoning_summary_text.delta',
      item_id: 'reasoning-1',
      summary_index: 0,
      delta: 'Checking the marker.',
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        type: 'reasoning',
        id: 'reasoning-1',
        encrypted_content: 'encrypted-reasoning',
      },
    },
    { type: 'response.output_item.added', output_index: 1, item },
    ...(toolCall
      ? [
          {
            type: 'response.function_call_arguments.delta',
            item_id: 'item-call',
            output_index: 1,
            delta: '{}',
          },
        ]
      : [
          {
            type: 'response.output_text.delta',
            item_id: 'message-1',
            output_index: 1,
            delta: text,
          },
        ]),
    {
      type: 'response.output_item.done',
      output_index: 1,
      item: {
        ...item,
        ...(toolCall ? { arguments: '{}', status: 'completed' } : {}),
      },
    },
    {
      type: 'response.completed',
      response: {
        usage: {
          input_tokens: 12,
          output_tokens: 4,
          input_tokens_details: { cached_tokens: 2 },
          output_tokens_details: { reasoning_tokens: 1 },
        },
      },
    },
  ];
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
    {
      headers: { 'content-type': 'text/event-stream' },
    },
  );
}

test('AI SDK registry and middleware share the callable provider contract', async (t) => {
  await using _home = await localHome(t);
  const requests: Record<string, unknown>[] = [];
  fakeFetch(t, async (_url: string, init?: RequestInit) => {
    const body = responsesRequest.parse(jsonBody(init));
    requests.push(body);
    assert.equal(body.model, 'account-specific-model');
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    return response('blue');
  });

  const provider = createCodex();
  const registry = createProviderRegistry({
    codex: wrapProvider({
      provider,
      languageModelMiddleware: defaultSettingsMiddleware({
        settings: {
          providerOptions: {
            openai: {
              store: true,
              // The SDK cannot infer capabilities from this custom model ID.
              forceReasoning: true,
              reasoningEffort: 'low',
            },
          },
        },
      }),
    }),
  });

  for (const model of [
    provider('account-specific-model'),
    codex.languageModel('account-specific-model'),
    registry.languageModel('codex:account-specific-model'),
  ]) {
    assert.equal(model.provider, 'codex.responses');
    const result = await generateText({
      model,
      messages: [
        { role: 'user', content: 'Read the marker.' },
        {
          role: 'assistant',
          content: [
            {
              type: 'reasoning',
              text: 'Checking the marker.',
              providerOptions: {
                openai: {
                  itemId: 'reasoning-1',
                  reasoningEncryptedContent: 'encrypted-reasoning',
                },
              },
            },
            {
              type: 'tool-call',
              toolCallId: 'call-1',
              toolName: 'read_marker',
              input: {},
              providerOptions: { openai: { itemId: 'item-call' } },
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'call-1',
              toolName: 'read_marker',
              output: { type: 'text', value: 'blue' },
            },
          ],
        },
        { role: 'user', content: 'What was the marker?' },
      ],
    });
    assert.equal(result.text, 'blue');
  }
  // The transport sets the body's `store` to false for every request; only the
  // input shows whether `store: false` was in force when the SDK encoded it.
  const input = [
    {
      role: 'user',
      content: [{ type: 'input_text', text: 'Read the marker.' }],
    },
    {
      type: 'reasoning',
      encrypted_content: 'encrypted-reasoning',
      summary: [{ type: 'summary_text', text: 'Checking the marker.' }],
    },
    {
      type: 'function_call',
      call_id: 'call-1',
      name: 'read_marker',
      arguments: '{}',
    },
    { type: 'function_call_output', call_id: 'call-1', output: 'blue' },
    {
      role: 'user',
      content: [{ type: 'input_text', text: 'What was the marker?' }],
    },
  ];
  assert.deepStrictEqual(
    requests.map((request) => request.input),
    [input, input, input],
  );
  assert.partialDeepStrictEqual(requests[2].reasoning, { effort: 'low' });
  assert.equal(provider.specificationVersion, 'v4');
  for (const getModel of [
    () => registry.embeddingModel('codex:unsupported'),
    () => registry.imageModel('codex:unsupported'),
    () => registry.transcriptionModel('codex:unsupported'),
    () => registry.speechModel('codex:unsupported'),
    () => registry.rerankingModel('codex:unsupported'),
  ]) {
    assert.throws(getModel, (error) => NoSuchModelError.isInstance(error));
  }
  assert.equal(typeof provider.files, 'undefined');
  assert.equal(typeof provider.skills, 'undefined');
  assert.equal(requests.length, 3);
});

test('the public model keeps host tool execution and stateless follow-up history', async (t) => {
  await using _home = await localHome(t);
  const requests: Record<string, unknown>[] = [];
  fakeFetch(t, async (url: string, init?: RequestInit) => {
    assert.equal(new URL(url).origin, 'https://chatgpt.com');
    const headers = new Headers(init?.headers);
    assert.match(headers.get('authorization') ?? '', /^Bearer header\./);
    assert.equal(headers.get('chatgpt-account-id'), 'account-a');
    const body = responsesRequest.parse(jsonBody(init));
    requests.push(body);
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.ok(
      z
        .array(z.string())
        .parse(body.include)
        .includes('reasoning.encrypted_content'),
    );
    assert.equal(body.max_output_tokens, undefined);
    return response(
      requests.length === 3 ? 'The previous marker was blue.' : 'blue',
      requests.length === 1,
    );
  });
  let executions = 0;
  const model = codex('gpt-5.5');
  assert.equal(model.provider, 'codex.responses');
  const result = streamText({
    model,
    prompt: 'Read the marker.',
    tools: {
      read_marker: tool({
        inputSchema: z.object({}),
        execute: async () => {
          executions++;
          return 'blue';
        },
      }),
    },
    stopWhen: isStepCount(3),
    maxRetries: 0,
  });
  assert.equal(await result.text, 'blue');
  assert.equal(executions, 1);
  assert.equal((await result.steps).length, 2);

  const followup = await generateText({
    model,
    messages: [
      { role: 'user', content: 'Read the marker.' },
      ...(await result.responseMessages),
      { role: 'user', content: 'What was the marker?' },
    ],
    maxRetries: 0,
  });
  assert.equal(followup.text, 'The previous marker was blue.');
  assert.equal(followup.usage.inputTokens, 12);
  assert.equal(followup.finalStep.reasoningText, 'Checking the marker.');
  assert.equal(followup.finalStep.response.id, 'response-1');
  const input = responsesInput.parse(requests[2].input);
  assert.ok(
    input.some(
      (item) => item.type === 'function_call' && item.call_id === 'call-1',
    ),
  );
  assert.ok(
    input.some(
      (item) => item.type === 'function_call_output' && item.output === 'blue',
    ),
  );
  assert.ok(
    input.some(
      (item) =>
        item.type === 'reasoning' &&
        item.encrypted_content === 'encrypted-reasoning',
    ),
  );
  assert.ok(input.every((item) => item.type !== 'item_reference'));
});

test('generateText uses streaming transport, including host tool calls', async (t) => {
  await using _home = await localHome(t);
  let requests = 0;
  fakeFetch(t, async () => response('blue', ++requests === 1));
  let executions = 0;
  const result = await generateText({
    model: createCodex()('gpt-5.5'),
    prompt: 'Read the marker.',
    tools: {
      read_marker: tool({
        inputSchema: z.object({}),
        execute: async () => {
          executions++;
          return 'blue';
        },
      }),
    },
    stopWhen: isStepCount(3),
    maxRetries: 0,
  });
  assert.deepEqual(
    { text: result.text, executions, steps: result.steps.length },
    { text: 'blue', executions: 1, steps: 2 },
  );
});

function partialResponse(...tail: object[]) {
  const events = [
    {
      type: 'response.created',
      response: {
        id: 'response-1',
        created_at: 1_700_000_000,
        model: 'gpt-5.5',
      },
    },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'message', id: 'message-1' },
    },
    {
      type: 'response.output_text.delta',
      item_id: 'message-1',
      output_index: 0,
      delta: 'blue',
    },
    ...tail,
  ];
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

test('generateText answers a stream that ends before response.completed as interrupted', async (t) => {
  await using _home = await localHome(t);
  fakeFetch(t, async () => partialResponse());
  const result = await generateText({
    model: createCodex()('gpt-5.5'),
    prompt: 'Read the marker.',
    maxRetries: 0,
  });
  assert.deepStrictEqual(
    { text: result.text, finishReason: result.finishReason },
    { text: 'blue', finishReason: 'interrupted' },
  );
});

test('generateText rejects with the error of an error event as it is', async (t) => {
  await using _home = await localHome(t);
  fakeFetch(t, async () =>
    partialResponse({
      type: 'error',
      code: 'server_error',
      message: 'The server had an error.',
      param: null,
      sequence_number: 4,
    }),
  );
  await assert.rejects(
    generateText({
      model: createCodex()('gpt-5.5'),
      prompt: 'Read the marker.',
      maxRetries: 0,
    }),
    (error: { message: unknown; code: unknown }) => {
      assert.deepStrictEqual(
        { message: error.message, code: error.code },
        { message: 'The server had an error.', code: 'server_error' },
      );
      return true;
    },
  );
});

test('authentication is lazy, notices account changes, and never uses an API key', async (t) => {
  await using home = await localHome(t);
  await writeFile(
    join(home.path, 'auth.json'),
    JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'do-not-use' }),
  );
  const model = codex('gpt-5.5');
  const accounts: string[] = [];
  fakeFetch(t, async (_url: string, init?: RequestInit) => {
    const account = z
      .string()
      .min(1)
      .parse(new Headers(init?.headers).get('chatgpt-account-id'));
    accounts.push(account);
    return response('ok');
  });
  await assert.rejects(
    generateText({ model, prompt: 'hello', maxRetries: 0 }),
    /codex login/i,
  );
  assert.deepEqual(accounts, []);
  for (const account of ['account-a', 'account-b']) {
    await writeFile(
      join(home.path, 'auth.json'),
      JSON.stringify(login(account)),
    );
    assert.equal(
      (await generateText({ model, prompt: 'hello', maxRetries: 0 })).text,
      'ok',
    );
  }
  assert.deepEqual(accounts, ['account-a', 'account-b']);
});

void test.each([true, false], (rotate) =>
  test(`concurrent providers refresh once and preserve native fields when the server ${rotate ? 'rotates' : 'keeps'} the refresh token`, async (t) => {
    await using home = await localHome(t);
    await writeFile(
      join(home.path, 'auth.json'),
      JSON.stringify(login('account-a', rotate ? 0 : Date.now() + 30_000)),
    );
    let refreshes = 0;
    const freshAccessToken = accessToken(Date.now() + 7_200_000);
    fakeFetch(t, async (url: string, init?: RequestInit) => {
      if (new URL(url).hostname === 'auth.openai.com') {
        refreshes++;
        assert.equal(
          responsesRequest.parse(jsonBody(init)).refresh_token,
          'refresh-account-a',
        );
        return Response.json({
          access_token: freshAccessToken,
          refresh_token: rotate ? 'rotated-refresh' : undefined,
          expires_in: 7200,
        });
      }
      assert.equal(
        new Headers(init?.headers).get('authorization'),
        `Bearer ${freshAccessToken}`,
      );
      return response('ok');
    });
    await Promise.all(
      Array.from({ length: 3 }, () =>
        generateText({
          model: createCodex()('gpt-5.5'),
          prompt: 'hello',
          maxRetries: 0,
        }),
      ),
    );
    const saved = savedLogin.parse(
      JSON.parse(await readFile(join(home.path, 'auth.json'), 'utf8')),
    );
    assert.equal(refreshes, 1);
    assert.equal(
      saved.tokens.refresh_token,
      rotate ? 'rotated-refresh' : 'refresh-account-a',
    );
    assert.equal(saved.tokens.id_token, 'original-id-token');
    assert.equal(saved.tokens.account_id, 'account-a');
    assert.deepEqual(saved.extra, { preserve: true });
    assert.equal(
      (await stat(join(home.path, 'auth.json'))).mode & 0o777,
      0o600,
    );
  }),
);

test('a request aborted while another request refreshes the login stops waiting for that refresh', async (t) => {
  await using home = await new TemporaryFiles().directory('chatgpt-provider-');
  fakeEnv(t, {
    ...process.env,
    CODEX_HOME: home.path,
    OPENAI_API_KEY: 'must-not-be-used',
  });
  const path = join(home.path, 'auth.json');
  await writeFile(path, JSON.stringify(login('account-a', 0)));
  const refreshing: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  let refreshes = 0;
  const freshAccessToken = accessToken(Date.now() + 7_200_000);
  fakeFetch(t, async (url: string) => {
    if (new URL(url).hostname === 'auth.openai.com') {
      refreshes++;
      refreshing.resolve();
      await release.promise;
      return Response.json({
        access_token: freshAccessToken,
        expires_in: 7200,
      });
    }
    return response('ok');
  });

  const refreshingRequest = generateText({
    model: codex('gpt-5.5'),
    prompt: 'hello',
    maxRetries: 0,
  });
  try {
    await refreshing.promise;
    const controller = new AbortController();
    const waitingRequest = generateText({
      model: codex('gpt-5.5'),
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
  assert.equal(saved.tokens.access_token, freshAccessToken);
});

test('a refresh cannot replace a newer native login', async (t) => {
  await using home = await localHome(t);
  await writeFile(
    join(home.path, 'auth.json'),
    JSON.stringify(login('account-a', 0)),
  );
  fakeFetch(t, async (url: string, init?: RequestInit) => {
    if (new URL(url).hostname === 'auth.openai.com') {
      await writeFile(
        join(home.path, 'auth.json'),
        JSON.stringify(login('account-b')),
      );
      return Response.json({
        access_token: accessToken(),
        refresh_token: 'stale-refresh',
        expires_in: 3600,
      });
    }
    assert.equal(
      new Headers(init?.headers).get('chatgpt-account-id'),
      'account-b',
    );
    return response('ok');
  });
  await generateText({
    model: createCodex()('gpt-5.5'),
    prompt: 'hello',
    maxRetries: 0,
  });
  assert.equal(
    savedLogin.parse(
      JSON.parse(await readFile(join(home.path, 'auth.json'), 'utf8')),
    ).tokens.refresh_token,
    'refresh-account-b',
  );
});

test('keyring mode uses the Codex service and canonical-home account', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'chatgpt-provider-',
  );
  const home = join(directory.path, 'home');
  await mkdir(home);
  const link = join(directory.path, 'link');
  await symlink(home, link);
  fakeEnv(t, {
    ...process.env,
    CODEX_HOME: link,
    OPENAI_API_KEY: 'must-not-be-used',
  });
  await writeFile(join(home, 'auth.json'), JSON.stringify(login()));
  await writeFile(
    join(home, 'config.toml'),
    'cli_auth_credentials_store = "keyring"\n',
  );
  const account = `cli|${hash('sha256', home).slice(0, 16)}`;
  fakeKeyring(
    t,
    class {
      constructor(service: string, username: string) {
        assert.equal(service, 'Codex Auth');
        assert.equal(username, account);
      }
      async getPassword() {
        return JSON.stringify(login('keyring-account'));
      }
    },
  );
  fakeFetch(t, async (_url: string, init?: RequestInit) => {
    assert.equal(
      new Headers(init?.headers).get('chatgpt-account-id'),
      'keyring-account',
    );
    return response('ok');
  });
  await generateText({
    model: createCodex()('gpt-5.5'),
    prompt: 'hello',
    maxRetries: 0,
  });
});

test('auto mode reads auth.json when the keyring has no Codex item', async (t) => {
  await using home = await localHome(t);
  await writeFile(
    join(home.path, 'config.toml'),
    'cli_auth_credentials_store = "auto"\n',
  );
  fakeKeyring(
    t,
    class {
      // The binding gives null for a missing item (#7523).
      async getPassword() {
        return null;
      }
    },
  );
  fakeFetch(t, async (_url: string, init?: RequestInit) => {
    assert.equal(
      new Headers(init?.headers).get('chatgpt-account-id'),
      'account-a',
    );
    return response('ok');
  });
  await generateText({
    model: codex('gpt-5.5'),
    prompt: 'hello',
    maxRetries: 0,
  });
});

test('ephemeral mode does not reuse an older auth.json', async (t) => {
  await using home = await localHome(t);
  await writeFile(
    join(home.path, 'config.toml'),
    'cli_auth_credentials_store = "ephemeral"\n',
  );
  const fetch = fakeFetch(t, async () => {
    throw new Error('must not call');
  });
  await assert.rejects(
    generateText({
      model: codex('gpt-5.5'),
      prompt: 'hello',
      maxRetries: 0,
    }),
    /ephemeral/i,
  );
  assert.equal(fetch.mock.callCount(), 0);
});

test('a request aborted while it refreshes the login saves the rotated tokens for the next request', async (t) => {
  await using home = await localHome(t);
  const path = join(home.path, 'auth.json');
  await writeFile(path, JSON.stringify(login('account-a', 0)));
  const freshAccessToken = accessToken(Date.now() + 7_200_000);
  const refreshing = new Latch();
  const release = new Latch();
  await using network = new Msw().intercept(
    http.post('https://auth.openai.com/oauth/token', async () => {
      refreshing.open();
      await release.wait();
      return Response.json({
        access_token: freshAccessToken,
        refresh_token: 'rotated',
        expires_in: 7200,
      });
    }),
    http.post('https://chatgpt.com/backend-api/codex/responses', () =>
      response('ok'),
    ),
  );
  const controller = new AbortController();
  const aborted = generateText({
    model: codex('gpt-5.5'),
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

  const { tokens: saved } = savedLogin.parse(
    JSON.parse(await readFile(path, 'utf8')),
  );
  assert.deepStrictEqual(
    { accessToken: saved.access_token, refreshToken: saved.refresh_token },
    { accessToken: freshAccessToken, refreshToken: 'rotated' },
  );
  await generateText({
    model: codex('gpt-5.5'),
    prompt: 'hello',
    maxRetries: 0,
  });
  assert.deepStrictEqual(
    network.requests.map((request) => ({
      path: new URL(request.url).pathname,
      authorization: request.headers.get('authorization'),
    })),
    [
      { path: '/oauth/token', authorization: null },
      {
        path: '/backend-api/codex/responses',
        authorization: `Bearer ${freshAccessToken}`,
      },
    ],
  );
});

void test.each(
  [
    { name: 'a login that is not JSON', stored: '{' },
    {
      name: 'an API key login',
      stored: JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'key' }),
    },
    {
      name: 'a login without an account id',
      stored: JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: { access_token: accessToken(), refresh_token: 'refresh-a' },
      }),
    },
  ],
  ({ name, stored }) =>
    test(`${name} fails the request with not-connected`, async (t) => {
      await using home = await localHome(t);
      await writeFile(join(home.path, 'auth.json'), stored);
      await using network = new Msw().intercept();

      const error = await rejection(
        generateText({
          model: codex('gpt-5.5'),
          prompt: 'hello',
          maxRetries: 0,
        }),
      );

      assert.deepStrictEqual(
        error,
        new CodexAuthError(
          'not-connected',
          'No usable local ChatGPT login. Run `codex login` on this machine.',
        ),
      );
      assert.deepStrictEqual(network.requests, []);
    }),
);

void test.each(['auth.json', '.'], (missing) =>
  test(`a home whose ${missing === '.' ? 'folder' : 'login file'} does not exist fails the request with not-connected`, async (t) => {
    await using home = await localHome(t);
    await rm(join(home.path, missing), { recursive: true });
    await using network = new Msw().intercept();

    const error = await rejection(
      generateText({
        model: codex('gpt-5.5'),
        prompt: 'hello',
        maxRetries: 0,
      }),
    );

    assert.deepStrictEqual(
      error,
      new CodexAuthError(
        'not-connected',
        'No usable local ChatGPT login. Run `codex login` on this machine.',
      ),
    );
    assert.deepStrictEqual(network.requests, []);
  }),
);

void test.each(
  [
    {
      store: 'ephemeral',
      message:
        'Codex uses ephemeral credentials, which cannot be shared. Run `codex login` with a persistent credential store.',
    },
    {
      store: 'unknown',
      message:
        'Cannot read cli_auth_credentials_store from the local Codex config.toml.',
    },
  ],
  ({ store, message }) =>
    test(`the credential store ${store} fails the request with not-connected`, async (t) => {
      await using home = await localHome(t);
      await writeFile(
        join(home.path, 'config.toml'),
        `cli_auth_credentials_store = "${store}"\n`,
      );
      await using network = new Msw().intercept();

      const error = await rejection(
        generateText({
          model: codex('gpt-5.5'),
          prompt: 'hello',
          maxRetries: 0,
        }),
      );

      assert.deepStrictEqual(
        error,
        new CodexAuthError('not-connected', message),
      );
      assert.deepStrictEqual(network.requests, []);
    }),
);

void test.each(
  [
    {
      name: 'refused with invalid_grant',
      code: 'refresh-token-invalid' as const,
      message:
        'The local ChatGPT login expired or was revoked. Run `codex login` again.',
      answer: () => Response.json({ error: 'invalid_grant' }, { status: 400 }),
    },
    {
      name: 'answered with status 503',
      code: 'refresh-failed' as const,
      message:
        'Could not refresh the local ChatGPT login. Retry the request; if it fails again, run `codex login`.',
      answer: () => new Response('unavailable', { status: 503 }),
    },
    {
      name: 'cut by the network',
      code: 'refresh-failed' as const,
      message:
        'Could not refresh the local ChatGPT login. Retry the request; if it fails again, run `codex login`.',
      answer: () => Response.error(),
    },
    {
      name: 'answered without an access token',
      code: 'refresh-failed' as const,
      message:
        'Could not refresh the local ChatGPT login. Retry the request; if it fails again, run `codex login`.',
      answer: () => Response.json({}),
    },
  ],
  ({ name, code, message, answer }) =>
    test(`a refresh ${name} fails the request with ${code} and keeps the stored login`, async (t) => {
      await using home = await localHome(t);
      const path = join(home.path, 'auth.json');
      const original = JSON.stringify(login('account-a', 0));
      await writeFile(path, original);
      await using _network = new Msw().intercept(
        http.post('https://auth.openai.com/oauth/token', answer),
      );

      const error = await rejection(
        generateText({
          model: codex('gpt-5.5'),
          prompt: 'hello',
          maxRetries: 0,
        }),
      );

      assert.deepStrictEqual(error, new CodexAuthError(code, message));
      assert.equal(await readFile(path, 'utf8'), original);
    }),
);

test('a login that changes during each refresh fails the request with refresh-failed', async (t) => {
  await using home = await localHome(t);
  const path = join(home.path, 'auth.json');
  await writeFile(path, JSON.stringify(login('account-a', 0)));
  let refreshes = 0;
  await using _network = new Msw().intercept(
    http.post('https://auth.openai.com/oauth/token', async () => {
      refreshes++;
      await writeFile(path, JSON.stringify(login(`changed-${refreshes}`, 0)));
      return Response.json({ access_token: accessToken(), expires_in: 3600 });
    }),
  );

  const error = await rejection(
    generateText({
      model: codex('gpt-5.5'),
      prompt: 'hello',
      maxRetries: 0,
    }),
  );

  assert.deepStrictEqual(
    error,
    new CodexAuthError(
      'refresh-failed',
      'The local Codex login changed repeatedly during refresh. Retry the request.',
    ),
  );
  assert.equal(refreshes, 3);
});

test('a request aborted during the last refresh of a login that keeps changing rejects with its abort', async (t) => {
  await using home = await localHome(t);
  const path = join(home.path, 'auth.json');
  await writeFile(path, JSON.stringify(login('account-a', 0)));
  const controller = new AbortController();
  let refreshes = 0;
  await using _network = new Msw().intercept(
    http.post('https://auth.openai.com/oauth/token', async () => {
      refreshes++;
      await writeFile(path, JSON.stringify(login(`changed-${refreshes}`, 0)));
      if (refreshes === 3) controller.abort();
      return Response.json({ access_token: accessToken(), expires_in: 3600 });
    }),
  );

  await assert.rejects(
    generateText({
      model: codex('gpt-5.5'),
      prompt: 'hello',
      maxRetries: 0,
      abortSignal: controller.signal,
    }),
    { name: 'AbortError' },
  );
  assert.equal(refreshes, 3);
});

test('a request aborted while its refresh fails rejects with its abort', async (t) => {
  await using home = await localHome(t);
  const path = join(home.path, 'auth.json');
  const original = JSON.stringify(login('account-a', 0));
  await writeFile(path, original);
  const refreshing = new Latch();
  const release = new Latch();
  await using _network = new Msw().intercept(
    http.post('https://auth.openai.com/oauth/token', async () => {
      refreshing.open();
      await release.wait();
      return new Response(null, { status: 503 });
    }),
  );
  const controller = new AbortController();
  const aborted = generateText({
    model: codex('gpt-5.5'),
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
      model: createCodex()('gpt-5.5'),
      prompt: 'hello',
      maxRetries: 0,
      abortSignal: controller.signal,
    }),
    { name: 'AbortError' },
  );
});
