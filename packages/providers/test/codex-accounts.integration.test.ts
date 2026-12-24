import { untilAborted } from '@zukhruf/async';
import { waitFor } from '@zukhruf/testing/async';
import { Msw } from '@zukhruf/testing/msw';
import { Postgres } from '@zukhruf/testing/postgres';
import { generateText } from 'ai';
import { http } from 'msw';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { z } from 'zod';

import {
  CodexAuthError,
  type CodexConnectionState,
  PostgresAccountStore,
  createCodexAccounts,
} from '@deepagents/providers/codex';

/** Installs the account tables on the pool, as a host does at deploy, then opens the store. */
async function openAccountStore(
  options: Parameters<typeof PostgresAccountStore.open>[0],
) {
  await PostgresAccountStore.install(options);
  return PostgresAccountStore.open(options);
}

const testPostgres = new Postgres({ environment: process.env });

const USERCODE_URL = 'https://auth.openai.com/api/accounts/deviceauth/usercode';
const POLL_URL = 'https://auth.openai.com/api/accounts/deviceauth/token';
const TOKEN_URL = 'https://auth.openai.com/oauth/token';
const RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses';
const MODELS_URL = 'https://chatgpt.com/backend-api/codex/models';

const ORIGINS = ['https://auth.openai.com', 'https://chatgpt.com'];

interface WireRequest {
  url: string;
  headers: Headers;
  signal: AbortSignal;
  body: Record<string, unknown> | undefined;
}

const jsonObject = z.record(z.string(), z.unknown());

const msw = new Msw();

function interceptWire(
  handle: (request: WireRequest) => Response | Promise<Response>,
) {
  const requests: WireRequest[] = [];
  const interception = msw.intercept(
    ...ORIGINS.map((origin) =>
      http.all(`${origin}/*`, async ({ request }) => {
        const url = new URL(request.url);
        const body = await request.text();
        const wire: WireRequest = {
          url: url.origin + url.pathname,
          headers: request.headers,
          signal: request.signal,
          body: !body
            ? undefined
            : request.headers.get('content-type')?.includes('json')
              ? jsonObject.parse(JSON.parse(body))
              : Object.fromEntries(new URLSearchParams(body)),
        };
        requests.push(wire);
        return handle(wire);
      }),
    ),
  );
  return Object.assign(requests, {
    [Symbol.asyncDispose]: interception.cleanup,
  });
}

/** Settles once the client gives up on the request. */
function abortOf(signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) =>
    signal.addEventListener('abort', () => resolve(), { once: true }),
  );
}

/**
 * Resolves when `pool` has got back `count` more connections; each read of an
 * account borrows one. Mirror a fix in claude-accounts.integration.test.ts.
 */
function connectionsReturned(pool: Pool, count: number) {
  const returned: PromiseWithResolvers<void> = Promise.withResolvers();
  let seen = 0;
  pool.on('release', () => {
    seen++;
    if (seen === count) returned.resolve();
  });
  return returned.promise;
}

/**
 * Resolves when a host waits for an owner's lock that another host holds.
 * Mirror a fix in claude-accounts.integration.test.ts.
 */
async function lockWaited(pool: Pool, signal: AbortSignal) {
  await waitFor(
    async () => {
      const waiting = await pool.query(
        `SELECT 1 FROM pg_locks
         WHERE locktype = 'advisory' AND NOT granted
           AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      );
      assert.equal(waiting.rowCount, 1);
    },
    { signal },
  );
}

/** Fails the request at the network level, as an unreachable host would. */
function unexpected(): Response {
  return Response.error();
}

function idToken(accountId: string) {
  const claims = {
    email: 'ada@example.com',
    'https://api.openai.com/auth': {
      chatgpt_account_id: accountId,
      chatgpt_plan_type: 'plus',
    },
  };
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

function tokenBody(
  accessToken: string,
  refreshToken: string,
  expiresIn = 3600,
) {
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    id_token: idToken('account-1'),
    expires_in: expiresIn,
  };
}

function tokens(accessToken: string, refreshToken: string, expiresIn = 3600) {
  return Response.json(tokenBody(accessToken, refreshToken, expiresIn));
}

/** Answers the device sign-in endpoints; the token exchange is per test. */
function deviceSignIn(request: WireRequest) {
  if (request.url === USERCODE_URL) {
    return Response.json({
      device_auth_id: 'device-1',
      user_code: 'ABCD-1234',
      interval: 0.01,
    });
  }
  if (request.url === POLL_URL) {
    return Response.json({
      authorization_code: 'authorization-1',
      code_challenge: 'challenge-1',
      code_verifier: 'verifier-1',
    });
  }
  return undefined;
}

function reply(text: string) {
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
      delta: text,
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: { type: 'message', id: 'message-1' },
    },
    {
      type: 'response.completed',
      response: { usage: { input_tokens: 12, output_tokens: 4 } },
    },
  ];
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

function connectedAccounts(
  store: PostgresAccountStore,
  changes: CodexConnectionState[] = [],
) {
  const settled = new Map<string, PromiseWithResolvers<void>>();
  const accounts = createCodexAccounts({
    store,
    onChange: (owner, state) => {
      changes.push(state);
      if (state.status === 'connected') settled.get(owner)?.resolve();
      if (state.status === 'error') {
        settled.get(owner)?.reject(new Error(state.message));
      }
    },
  });
  return {
    accounts,
    /** Resolves once device sign-in for this owner reports `connected`. */
    signIn: async (owner: string) => {
      const signedIn: PromiseWithResolvers<void> = Promise.withResolvers();
      settled.set(owner, signedIn);
      await Promise.all([accounts.connect(owner), signedIn.promise]);
    },
  };
}

function ask(accounts: ReturnType<typeof createCodexAccounts>, owner: string) {
  return generateText({
    model: accounts.provider(owner)('gpt-5.5'),
    prompt: 'hello',
    maxRetries: 0,
  });
}

test('device sign-in connects the account and authenticates its models', async () => {
  await using db = await testPostgres.database();
  const changes: CodexConnectionState[] = [];
  const { accounts, signIn } = connectedAccounts(
    await openAccountStore({ pool: db.pool() }),
    changes,
  );
  let polls = 0;
  await using requests = interceptWire((request) => {
    if (request.url === POLL_URL && ++polls === 1) {
      return new Response(null, { status: 403 });
    }
    const signInResponse = deviceSignIn(request);
    if (signInResponse) return signInResponse;
    if (request.url === TOKEN_URL) return tokens('access-1', 'refresh-1');
    if (request.url === RESPONSES_URL) return reply('hi');
    return unexpected();
  });

  try {
    await signIn('owner-a');
    const state = await accounts.state('owner-a');
    const result = await ask(accounts, 'owner-a');

    assert.strictEqual(changes[0].status, 'pending');
    assert.equal(changes[0].userCode, 'ABCD-1234');
    assert.equal(
      changes[0].verificationUrl,
      'https://auth.openai.com/codex/device',
    );
    assert.strictEqual(state.status, 'connected');
    assert.deepStrictEqual(
      {
        accountId: state.user?.accountId,
        email: state.user?.email,
        plan: state.user?.plan,
      },
      { accountId: 'account-1', email: 'ada@example.com', plan: 'plus' },
    );
    const exchange = requests.find((request) => request.url === TOKEN_URL);
    assert.equal(exchange?.body?.grant_type, 'authorization_code');
    assert.equal(exchange.body.code, 'authorization-1');
    assert.equal(exchange.body.code_verifier, 'verifier-1');
    assert.equal(result.text, 'hi');
    const modelRequest = requests.find(
      (request) => request.url === RESPONSES_URL,
    );
    assert.equal(modelRequest?.headers.get('authorization'), 'Bearer access-1');
    assert.equal(modelRequest.headers.get('chatgpt-account-id'), 'account-1');
  } finally {
    await accounts.cancel('owner-a');
  }
});

test('an authorization arriving after the owner cancelled the sign-in saves nothing', async () => {
  await using db = await testPostgres.database();
  const polling: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  const reported = Promise.withResolvers<CodexConnectionState>();
  let released = false;
  const accounts = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    onChange: (_owner, state) => {
      if (released) reported.resolve(state);
    },
  });
  // Cancelling aborts the poll in flight, so the authorization the server sends
  // afterwards never reaches the sign-in.
  await using _wire = interceptWire(async (request) => {
    if (request.url === POLL_URL) {
      polling.resolve();
      await release.promise;
    }
    if (request.url === TOKEN_URL) return tokens('access-1', 'refresh-1');
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    await accounts.connect('owner-a');
    await polling.promise;
    await accounts.cancel('owner-a');
    released = true;
    release.resolve();
    const report = await reported.promise;
    const failure = await ask(accounts, 'owner-a').catch(
      (error: unknown) => error,
    );

    assert.deepStrictEqual(report, { status: 'unauthenticated' });
    assert.deepStrictEqual(await accounts.state('owner-a'), {
      status: 'unauthenticated',
    });
    assert.ok(failure instanceof CodexAuthError);
    assert.equal(failure.code, 'not-connected');
  } finally {
    await accounts.cancel('owner-a');
  }
});

test('cancelling a sign-in aborts its device poll in flight and polls no more', async (t) => {
  await using db = await testPostgres.database();
  const polling = Promise.withResolvers<AbortSignal>();
  const reported = Promise.withResolvers<CodexConnectionState>();
  const accounts = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    onChange: (_owner, state) => {
      if (state.status === 'unauthenticated') reported.resolve(state);
    },
  });
  await using requests = interceptWire((request) => {
    if (request.url === POLL_URL) {
      polling.resolve(request.signal);
      return new Promise<never>(() => {});
    }
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    await accounts.connect('owner-a');
    const poll = await polling.promise;
    await accounts.cancel('owner-a');
    await untilAborted(abortOf(poll), t.signal);
    const report = await reported.promise;

    assert.deepStrictEqual(report, { status: 'unauthenticated' });
    assert.equal(requests.filter(({ url }) => url === POLL_URL).length, 1);
  } finally {
    await accounts.cancel('owner-a');
  }
});

test('disconnecting during sign-in aborts the device poll in flight', async (t) => {
  await using db = await testPostgres.database();
  const polling = Promise.withResolvers<AbortSignal>();
  const accounts = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
  });
  await using _wire = interceptWire((request) => {
    if (request.url === POLL_URL) {
      polling.resolve(request.signal);
      return new Promise<never>(() => {});
    }
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    await accounts.connect('owner-a');
    const poll = await polling.promise;
    const disconnected = await accounts.disconnect('owner-a');
    await untilAborted(abortOf(poll), t.signal);

    assert.deepStrictEqual(disconnected, { status: 'unauthenticated' });
  } finally {
    await accounts.cancel('owner-a');
  }
});

test('cancelling a sign-in aborts its code exchange in flight and saves nothing', async (t) => {
  await using db = await testPostgres.database();
  const exchanging = Promise.withResolvers<AbortSignal>();
  const reported = Promise.withResolvers<CodexConnectionState>();
  const accounts = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    onChange: (_owner, state) => {
      if (state.status === 'unauthenticated') reported.resolve(state);
    },
  });
  await using _wire = interceptWire((request) => {
    if (request.url === TOKEN_URL) {
      exchanging.resolve(request.signal);
      return new Promise<never>(() => {});
    }
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    await accounts.connect('owner-a');
    const exchange = await exchanging.promise;
    await accounts.cancel('owner-a');
    await untilAborted(abortOf(exchange), t.signal);

    assert.deepStrictEqual(await reported.promise, {
      status: 'unauthenticated',
    });
    assert.deepStrictEqual(await accounts.state('owner-a'), {
      status: 'unauthenticated',
    });
  } finally {
    await accounts.cancel('owner-a');
  }
});

test('a failed device code request is reported and sign-in can start again', async () => {
  await using db = await testPostgres.database();
  const accounts = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
  });
  let codeRequests = 0;
  await using _wire = interceptWire((request) => {
    if (request.url === USERCODE_URL && ++codeRequests === 1) {
      return new Response('secret-device-detail', { status: 503 });
    }
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    const failed = await accounts.connect('owner-a');
    const retried = await accounts.connect('owner-a');

    assert.equal(failed.status, 'error');
    assert.doesNotMatch(JSON.stringify(failed), /secret-device-detail/);
    assert.equal(retried.status, 'pending');
  } finally {
    await accounts.cancel('owner-a');
  }
});

test('a revoked refresh token disconnects the account and reports it', async () => {
  await using db = await testPostgres.database();
  const changes: CodexConnectionState[] = [];
  const { accounts, signIn } = connectedAccounts(
    await openAccountStore({ pool: db.pool() }),
    changes,
  );
  await using _wire = interceptWire((request) => {
    if (
      request.url === TOKEN_URL &&
      request.body?.grant_type === 'authorization_code'
    ) {
      return tokens('access-1', 'refresh-1', 30);
    }
    if (request.url === TOKEN_URL) {
      return Response.json(
        {
          error: 'refresh_token_reused',
          error_description: 'secret-refresh-detail',
        },
        { status: 401 },
      );
    }
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    await signIn('owner-a');
    const failure = await ask(accounts, 'owner-a').catch(
      (error: unknown) => error,
    );

    assert.ok(failure instanceof CodexAuthError);
    assert.equal(failure.code, 'refresh-token-invalid');
    assert.doesNotMatch(failure.message, /secret-refresh-detail/);
    assert.deepStrictEqual(await accounts.state('owner-a'), {
      status: 'unauthenticated',
    });
    assert.deepStrictEqual(changes.at(-1), { status: 'unauthenticated' });
  } finally {
    await accounts.cancel('owner-a');
  }
});

test('concurrent requests on an expiring token refresh once and keep the account connected', async (t) => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const { accounts, signIn } = connectedAccounts(
    await openAccountStore({ pool }),
  );
  let validRefreshToken = 'refresh-1';
  let refreshes = 0;
  const overlapping: PromiseWithResolvers<void> = Promise.withResolvers();
  await using requests = interceptWire(async (request) => {
    if (
      request.url === TOKEN_URL &&
      request.body?.grant_type === 'authorization_code'
    ) {
      return tokens('access-1', 'refresh-1', 30);
    }
    if (request.url === TOKEN_URL) {
      refreshes++;
      // OpenAI rotates refresh tokens: a second use of the old one fails.
      if (request.body?.refresh_token !== validRefreshToken) {
        return Response.json(
          { error: 'refresh_token_reused' },
          { status: 401 },
        );
      }
      validRefreshToken = 'refresh-2';
      await overlapping.promise;
      return tokens('access-2', 'refresh-2');
    }
    if (request.url === RESPONSES_URL) return reply('hi');
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    await signIn('owner-a');
    // Each request reads the expiring token, and the one that refreshes reads it
    // again under the lock: then all three have seen the old token.
    const allRead = connectionsReturned(pool, 4);
    const asking = Promise.all([
      ask(accounts, 'owner-a'),
      ask(accounts, 'owner-a'),
      ask(accounts, 'owner-a'),
    ]);
    await untilAborted(allRead, t.signal);
    overlapping.resolve();
    const results = await asking;

    assert.deepStrictEqual(
      results.map((result) => result.text),
      ['hi', 'hi', 'hi'],
    );
    assert.equal(refreshes, 1);
    assert.deepStrictEqual(
      requests
        .filter((request) => request.url === RESPONSES_URL)
        .map((request) => request.headers.get('authorization')),
      ['Bearer access-2', 'Bearer access-2', 'Bearer access-2'],
    );
    assert.equal((await accounts.state('owner-a')).status, 'connected');
  } finally {
    await accounts.cancel('owner-a');
  }
});

test('a failed refresh keeps the account and hides the token endpoint body', async () => {
  await using db = await testPostgres.database();
  const { accounts, signIn } = connectedAccounts(
    await openAccountStore({ pool: db.pool() }),
  );
  let refreshes = 0;
  await using _wire = interceptWire((request) => {
    if (
      request.url === TOKEN_URL &&
      request.body?.grant_type === 'authorization_code'
    ) {
      return tokens('access-1', 'refresh-1', 30);
    }
    if (request.url === TOKEN_URL) {
      refreshes++;
      return refreshes === 1
        ? new Response('secret-outage-detail', { status: 503 })
        : tokens('access-2', 'refresh-2');
    }
    if (request.url === RESPONSES_URL) return reply('recovered');
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    await signIn('owner-a');
    const failure = await ask(accounts, 'owner-a').catch(
      (error: unknown) => error,
    );
    const retried = await ask(accounts, 'owner-a');

    assert.ok(failure instanceof CodexAuthError);
    assert.equal(failure.code, 'refresh-failed');
    assert.doesNotMatch(failure.message, /secret-outage-detail/);
    assert.equal(retried.text, 'recovered');
  } finally {
    await accounts.cancel('owner-a');
  }
});

test('a rejected access token is refreshed once and the request retried', async () => {
  await using db = await testPostgres.database();
  const { accounts, signIn } = connectedAccounts(
    await openAccountStore({ pool: db.pool() }),
  );
  let refreshes = 0;
  await using requests = interceptWire((request) => {
    if (
      request.url === TOKEN_URL &&
      request.body?.grant_type === 'authorization_code'
    ) {
      return tokens('access-1', 'refresh-1');
    }
    if (request.url === TOKEN_URL) {
      refreshes++;
      return tokens('access-2', 'refresh-2');
    }
    if (request.url === RESPONSES_URL) {
      return request.headers.get('authorization') === 'Bearer access-1'
        ? Response.json({ detail: 'Unauthorized' }, { status: 401 })
        : reply('after refresh');
    }
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    await signIn('owner-a');
    const result = await ask(accounts, 'owner-a');

    assert.equal(result.text, 'after refresh');
    assert.equal(refreshes, 1);
    assert.deepStrictEqual(
      requests
        .filter((request) => request.url === RESPONSES_URL)
        .map((request) => request.headers.get('authorization')),
      ['Bearer access-1', 'Bearer access-2'],
    );
  } finally {
    await accounts.cancel('owner-a');
  }
});

test('a refresh finishing after a disconnect cannot reconnect the account', async () => {
  await using db = await testPostgres.database();
  const { accounts, signIn } = connectedAccounts(
    await openAccountStore({ pool: db.pool() }),
  );
  const refreshing: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  await using _wire = interceptWire(async (request) => {
    if (
      request.url === TOKEN_URL &&
      request.body?.grant_type === 'authorization_code'
    ) {
      return tokens('access-1', 'refresh-1', 30);
    }
    if (request.url === TOKEN_URL) {
      refreshing.resolve();
      await release.promise;
      return tokens('access-2', 'refresh-2');
    }
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    await signIn('owner-a');
    const asking = ask(accounts, 'owner-a').catch((error: unknown) => error);
    await refreshing.promise;
    await accounts.disconnect('owner-a');
    release.resolve();
    const failure = await asking;

    assert.ok(failure instanceof CodexAuthError);
    assert.equal(failure.code, 'not-connected');
    assert.deepStrictEqual(await accounts.state('owner-a'), {
      status: 'unauthenticated',
    });
  } finally {
    await accounts.cancel('owner-a');
  }
});

test('models are listed for the connected account', async () => {
  await using db = await testPostgres.database();
  const { accounts, signIn } = connectedAccounts(
    await openAccountStore({ pool: db.pool() }),
  );
  await using requests = interceptWire((request) => {
    if (request.url === TOKEN_URL) return tokens('access-1', 'refresh-1');
    if (request.url === MODELS_URL) {
      return Response.json({
        models: [{ slug: 'gpt-5.5' }, { slug: 'gpt-5.5-mini' }],
      });
    }
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    await signIn('owner-a');
    const models = await accounts.listModels('owner-a');

    assert.deepStrictEqual(models, ['gpt-5.5', 'gpt-5.5-mini']);
    const listing = requests.find((request) => request.url === MODELS_URL);
    assert.equal(listing?.headers.get('authorization'), 'Bearer access-1');
    assert.equal(listing.headers.get('chatgpt-account-id'), 'account-1');
  } finally {
    await accounts.cancel('owner-a');
  }
});

test('a sign-in rejected at authorization is reported without the response body and can start again', async () => {
  await using db = await testPostgres.database();
  const changes: CodexConnectionState[] = [];
  const failed: PromiseWithResolvers<void> = Promise.withResolvers();
  const accounts = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    onChange: (_owner, state) => {
      changes.push(state);
      if (state.status === 'error') failed.resolve();
    },
  });
  await using _wire = interceptWire((request) => {
    if (request.url === TOKEN_URL) {
      return Response.json(
        { error: 'invalid_grant', error_description: 'secret-exchange-detail' },
        { status: 400 },
      );
    }
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    await accounts.connect('owner-a');
    await failed.promise;
    const restarted = await accounts.connect('owner-a');

    assert.equal(changes.at(-2)?.status, 'error');
    assert.doesNotMatch(JSON.stringify(changes), /secret-exchange-detail/);
    assert.equal(restarted.status, 'pending');
  } finally {
    await accounts.cancel('owner-a');
  }
});

test('connecting again while a sign-in is pending keeps the same code', async () => {
  await using db = await testPostgres.database();
  const accounts = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
  });
  await using requests = interceptWire((request) => {
    if (request.url === POLL_URL) return new Response(null, { status: 403 });
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    const first = await accounts.connect('owner-a');
    const second = await accounts.connect('owner-a');

    assert.deepStrictEqual(second, first);
    assert.equal(
      requests.filter((request) => request.url === USERCODE_URL).length,
      1,
    );
  } finally {
    await accounts.cancel('owner-a');
  }
});

test('a connection without an account identifier fails model requests before sending them', async () => {
  await using db = await testPostgres.database();
  const { accounts, signIn } = connectedAccounts(
    await openAccountStore({ pool: db.pool() }),
  );
  await using requests = interceptWire((request) => {
    if (request.url === TOKEN_URL) {
      return Response.json({
        access_token: 'opaque-access',
        refresh_token: 'refresh-1',
        id_token: `header.${Buffer.from(JSON.stringify({ email: 'ada@example.com' })).toString('base64url')}.signature`,
        expires_in: 3600,
      });
    }
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    await signIn('owner-a');
    const failure = await ask(accounts, 'owner-a').catch(
      (error: unknown) => error,
    );

    assert.ok(failure instanceof CodexAuthError);
    assert.equal(failure.code, 'missing-account-id');
    assert.ok(requests.every((request) => request.url !== RESPONSES_URL));
  } finally {
    await accounts.cancel('owner-a');
  }
});

test('two hosts refreshing one owner at once spend its refresh token once', async (t) => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const hostA = connectedAccounts(await openAccountStore({ pool }));
  const hostB = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
  });
  let validRefreshToken = 'refresh-1';
  let refreshes = 0;
  await using requests = interceptWire(async (request) => {
    if (
      request.url === TOKEN_URL &&
      request.body?.grant_type === 'authorization_code'
    ) {
      return tokens('access-1', 'refresh-1', 30);
    }
    if (request.url === TOKEN_URL) {
      refreshes++;
      // OpenAI rotates refresh tokens: a second use of the old one fails.
      if (request.body?.refresh_token !== validRefreshToken) {
        return Response.json(
          { error: 'refresh_token_reused' },
          { status: 401 },
        );
      }
      validRefreshToken = 'refresh-2';
      // The other host waits for the owner's lock while this one refreshes.
      await lockWaited(pool, t.signal);
      return tokens('access-2', 'refresh-2');
    }
    if (request.url === RESPONSES_URL) return reply('hi');
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    await hostA.signIn('owner-a');
    const results = await Promise.all([
      ask(hostA.accounts, 'owner-a'),
      ask(hostB, 'owner-a'),
    ]);

    assert.deepStrictEqual(
      {
        texts: results.map((result) => result.text),
        refreshes,
        authorizations: requests
          .filter((request) => request.url === RESPONSES_URL)
          .map((request) => request.headers.get('authorization')),
        states: [
          (await hostA.accounts.state('owner-a')).status,
          (await hostB.state('owner-a')).status,
        ],
      },
      {
        texts: ['hi', 'hi'],
        refreshes: 1,
        authorizations: ['Bearer access-2', 'Bearer access-2'],
        states: ['connected', 'connected'],
      },
    );
  } finally {
    await hostA.accounts.cancel('owner-a');
  }
});

test('a disconnect on one host wins over a refresh in flight on another', async () => {
  await using db = await testPostgres.database();
  const hostA = connectedAccounts(await openAccountStore({ pool: db.pool() }));
  const hostB = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
  });
  const refreshing: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  await using _wire = interceptWire(async (request) => {
    if (
      request.url === TOKEN_URL &&
      request.body?.grant_type === 'authorization_code'
    ) {
      return tokens('access-1', 'refresh-1', 30);
    }
    if (request.url === TOKEN_URL) {
      refreshing.resolve();
      await release.promise;
      return tokens('access-2', 'refresh-2');
    }
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    await hostA.signIn('owner-a');
    const asking = ask(hostA.accounts, 'owner-a').catch(
      (error: unknown) => error,
    );
    await refreshing.promise;
    await hostB.disconnect('owner-a');
    release.resolve();
    const failure = await asking;

    assert.ok(failure instanceof CodexAuthError);
    assert.deepStrictEqual(
      {
        code: failure.code,
        hostA: await hostA.accounts.state('owner-a'),
        hostB: await hostB.state('owner-a'),
      },
      {
        code: 'not-connected',
        hostA: { status: 'unauthenticated' },
        hostB: { status: 'unauthenticated' },
      },
    );
  } finally {
    await hostA.accounts.cancel('owner-a');
  }
});

test('a sign-in pending on one host shows on another, and a cancel there saves nothing', async () => {
  await using db = await testPostgres.database();
  const polling: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  const reported = Promise.withResolvers<CodexConnectionState>();
  let released = false;
  const hostA = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    onChange: (_owner, state) => {
      if (released) reported.resolve(state);
    },
  });
  const hostB = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
  });
  await using _wire = interceptWire(async (request) => {
    if (request.url === POLL_URL) {
      polling.resolve();
      await release.promise;
    }
    if (request.url === TOKEN_URL) return tokens('access-1', 'refresh-1');
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    const pending = await hostA.connect('owner-a');
    await polling.promise;
    const seenOnB = await hostB.state('owner-a');
    await hostB.cancel('owner-a');
    released = true;
    release.resolve();
    const report = await reported.promise;

    assert.deepStrictEqual(
      {
        seenOnB,
        report,
        hostA: await hostA.state('owner-a'),
        hostB: await hostB.state('owner-a'),
      },
      {
        seenOnB: pending,
        report: { status: 'unauthenticated' },
        hostA: { status: 'unauthenticated' },
        hostB: { status: 'unauthenticated' },
      },
    );
  } finally {
    await hostA.cancel('owner-a');
  }
});
