import { untilAborted } from '@zukhruf/async';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { test } from '@zukhruf/parameterized-test';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { Msw } from '@zukhruf/testing/msw';
import { Postgres } from '@zukhruf/testing/postgres';
import { generateText } from 'ai';
import { http } from 'msw';
import assert from 'node:assert/strict';
import { aborted } from 'node:util';
import type { Pool } from 'pg';
import { z } from 'zod';

import {
  AccountStore,
  CodexAuthError,
  type CodexConnectionState,
  createCodexAccounts,
} from '@deepagents/providers/codex';

/** A store on the pool with its tables made, so a test can write or lock their rows itself. */
async function openAccountStore({ pool }: { pool: Pool }) {
  const store = new AccountStore(
    new PostgresDatabase(new NodePostgresQueryable(pool), { schema: 'public' }),
    { clock: globalThis },
  );
  await store.provision();
  return store;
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

/**
 * Resolves when `count` sessions of the database wait for a lock.
 * Mirror a fix in claude-accounts.integration.test.ts.
 */
async function sessionsWaiting(pool: Pool, count: number, signal: AbortSignal) {
  await waitFor(
    async () => {
      const waiting = await pool.query(
        `SELECT 1 FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      assert.equal(waiting.rowCount, count);
    },
    { signal },
  );
}

/**
 * Makes the first save of an account wait with its row written and not
 * committed, until the returned connection is closed.
 * Mirror a fix in claude-accounts.integration.test.ts.
 */
async function holdFirstSave(pool: Pool) {
  const holder = await pool.connect();
  await holder.query(`
    CREATE FUNCTION hold_save() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_advisory_xact_lock(9373); RETURN NULL; END $$;
    CREATE TRIGGER hold_save AFTER INSERT ON provider_accounts
    FOR EACH ROW EXECUTE FUNCTION hold_save();
    SELECT pg_advisory_lock(9373);
  `);
  return holder;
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
  store: AccountStore,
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
  const changes: string[] = [];
  const accounts = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    onChange: (_owner, state) => {
      changes.push(state.status);
      if (state.status === 'unauthenticated') reported.resolve(state);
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
    const changesAtCancel = [...changes];
    release.resolve();
    const report = await reported.promise;
    const failure = await ask(accounts, 'owner-a').catch(
      (error: unknown) => error,
    );

    assert.deepStrictEqual(changesAtCancel, ['pending', 'unauthenticated']);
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
    await untilAborted(aborted(poll, requests), t.signal);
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
    const disconnected = await accounts.disconnect('owner-a');
    await untilAborted(aborted(poll, requests), t.signal);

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
  await using requests = interceptWire((request) => {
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
    await untilAborted(aborted(exchange, requests), t.signal);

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

test('a cancel resolves after the last store read of the sign-in it ends', async (t) => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const polling: PromiseWithResolvers<void> = Promise.withResolvers();
  const reported: PromiseWithResolvers<void> = Promise.withResolvers();
  const accounts = createCodexAccounts({
    store: await openAccountStore({ pool }),
    onChange: (_owner, state) => {
      if (state.status === 'unauthenticated') reported.resolve();
    },
  });
  await using _wire = interceptWire((request) => {
    if (request.url === POLL_URL) {
      polling.resolve();
      return new Promise<never>(() => {});
    }
    return deviceSignIn(request) ?? unexpected();
  });
  let borrowed = 0;
  pool.on('acquire', () => {
    borrowed++;
  });

  await accounts.connect('owner-a');
  await untilAborted(polling.promise, t.signal);
  await accounts.cancel('owner-a');
  const borrowedAtCancel = borrowed;
  // The sign-in reports after its last read of the store.
  await untilAborted(reported.promise, t.signal);

  assert.equal(borrowed, borrowedAtCancel);
});

test('a disconnect resolves after the last store read of the sign-in it ends', async (t) => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const polling: PromiseWithResolvers<void> = Promise.withResolvers();
  const reported: PromiseWithResolvers<void> = Promise.withResolvers();
  let reports = 0;
  const accounts = createCodexAccounts({
    store: await openAccountStore({ pool }),
    onChange: (_owner, state) => {
      // One report is the disconnect's own, the other the sign-in's.
      if (state.status === 'unauthenticated') {
        reports++;
        if (reports === 2) reported.resolve();
      }
    },
  });
  await using _wire = interceptWire((request) => {
    if (request.url === POLL_URL) {
      polling.resolve();
      return new Promise<never>(() => {});
    }
    return deviceSignIn(request) ?? unexpected();
  });
  let borrowed = 0;
  pool.on('acquire', () => {
    borrowed++;
  });

  await accounts.connect('owner-a');
  await untilAborted(polling.promise, t.signal);
  await accounts.disconnect('owner-a');
  const borrowedAtDisconnect = borrowed;
  await untilAborted(reported.promise, t.signal);

  assert.equal(borrowed, borrowedAtDisconnect);
});

test('a cancel also ends the poll of a sign-in that another host cancelled first', async (t) => {
  await using db = await testPostgres.database();
  const polling: PromiseWithResolvers<void> = Promise.withResolvers();
  const changes: string[] = [];
  const hostA = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    onChange: (_owner, state) => void changes.push(state.status),
  });
  const hostB = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
  });
  await using _wire = interceptWire((request) => {
    if (request.url === POLL_URL) {
      polling.resolve();
      return new Promise<never>(() => {});
    }
    return deviceSignIn(request) ?? unexpected();
  });

  await hostA.connect('owner-a');
  await untilAborted(polling.promise, t.signal);
  await hostB.cancel('owner-a');
  await hostA.cancel('owner-a');

  assert.deepStrictEqual(changes, ['pending', 'unauthenticated']);
});

test('a cancel ends a sign-in whose device code request is still in flight', async (t) => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const requesting: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  const changes: string[] = [];
  const accounts = createCodexAccounts({
    store: await openAccountStore({ pool }),
    onChange: (_owner, state) => void changes.push(state.status),
  });
  await using requests = interceptWire(async (request) => {
    if (request.url === USERCODE_URL) {
      requesting.resolve();
      await release.promise;
    }
    if (request.url === POLL_URL) return new Response(null, { status: 403 });
    return deviceSignIn(request) ?? unexpected();
  });
  let borrowed = 0;
  pool.on('acquire', () => {
    borrowed++;
  });

  try {
    const connecting = accounts.connect('owner-a');
    await untilAborted(requesting.promise, t.signal);
    await accounts.cancel('owner-a');
    const borrowedAtCancel = borrowed;
    release.resolve();
    const connected = await connecting;

    assert.deepStrictEqual(connected, { status: 'unauthenticated' });
    assert.deepStrictEqual(changes, ['unauthenticated']);
    assert.equal(borrowed, borrowedAtCancel);
    assert.equal(requests.filter(({ url }) => url === POLL_URL).length, 0);
  } finally {
    await accounts.cancel('owner-a');
  }
});

test('a cancel ends a sign-in that is being stored', async (t) => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const accounts = createCodexAccounts({
    store: await openAccountStore({ pool }),
  });
  await using requests = interceptWire((request) => {
    if (request.url === POLL_URL) return new Response(null, { status: 403 });
    return deviceSignIn(request) ?? unexpected();
  });
  const writer = await pool.connect();

  try {
    // Holds back the sign-in's row, but not the reads before it.
    await writer.query(`
      BEGIN;
      INSERT INTO provider_account_sign_ins (provider, owner, state, pending, version, expires_at)
      VALUES ('codex', 'owner-a', 'other', '{}', 0, 0)`);
    const connecting = accounts.connect('owner-a');
    await sessionsWaiting(pool, 1, t.signal);
    // The cancel's own delete finds no row and gives its connection back.
    const deleted = connectionsReturned(pool, 1);
    const cancelling = accounts.cancel('owner-a');
    await untilAborted(deleted, t.signal);
    await writer.query('ROLLBACK');
    const connected = await connecting;
    await cancelling;

    assert.deepStrictEqual(connected, { status: 'unauthenticated' });
    assert.deepStrictEqual(await accounts.state('owner-a'), {
      status: 'unauthenticated',
    });
    assert.equal(requests.filter(({ url }) => url === POLL_URL).length, 0);
  } finally {
    // Closes its transaction too, when the test failed before the ROLLBACK.
    writer.release(true);
    await accounts.cancel('owner-a');
  }
});

test('two sign-ins of one owner that start at once leave the later one', async (t) => {
  await using db = await testPostgres.database();
  const accounts = createCodexAccounts({
    // One connection, so the calls request their codes in the order they start.
    store: await openAccountStore({ pool: db.pool({ max: 1 }) }),
  });
  const bothRequested: PromiseWithResolvers<void> = Promise.withResolvers();
  let codeRequests = 0;
  await using _wire = interceptWire(async (request) => {
    if (request.url === USERCODE_URL) {
      codeRequests++;
      const code = `CODE-${codeRequests}`;
      if (codeRequests === 2) bothRequested.resolve();
      await bothRequested.promise;
      return Response.json({
        device_auth_id: 'device-1',
        user_code: code,
        interval: 0.01,
      });
    }
    if (request.url === POLL_URL) return new Response(null, { status: 403 });
    return unexpected();
  });

  try {
    const [, later] = await untilAborted(
      Promise.all([accounts.connect('owner-a'), accounts.connect('owner-a')]),
      t.signal,
    );

    assert.strictEqual(later.status, 'pending');
    assert.equal(later.userCode, 'CODE-2');
    assert.deepStrictEqual(await accounts.state('owner-a'), later);
  } finally {
    await accounts.cancel('owner-a');
  }
});

test('a sign-in that starts leaves the one that another host stored since', async (t) => {
  await using db = await testPostgres.database();
  const hostA = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
  });
  const changes: CodexConnectionState[] = [];
  const hostB = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    onChange: (_owner, state) => void changes.push(state),
  });
  const requesting: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  let codeRequests = 0;
  await using _wire = interceptWire(async (request) => {
    if (request.url === USERCODE_URL) {
      codeRequests++;
      const code = `CODE-${codeRequests}`;
      if (codeRequests === 1) {
        requesting.resolve();
        await release.promise;
      }
      return Response.json({
        device_auth_id: 'device-1',
        user_code: code,
        interval: 0.01,
      });
    }
    if (request.url === POLL_URL) return new Response(null, { status: 403 });
    return unexpected();
  });

  try {
    const connecting = hostA.connect('owner-a');
    await untilAborted(requesting.promise, t.signal);
    const stored = await hostB.connect('owner-a');
    release.resolve();
    const connected = await connecting;

    assert.strictEqual(stored.status, 'pending');
    assert.equal(stored.userCode, 'CODE-2');
    assert.deepStrictEqual(changes, [stored]);
    assert.deepStrictEqual(connected, stored);
    assert.deepStrictEqual(await hostB.state('owner-a'), stored);
  } finally {
    release.resolve();
    await hostA.cancel('owner-a');
    await hostB.cancel('owner-a');
  }
});

test('a sign-in that starts does not show after another host disconnected', async (t) => {
  await using db = await testPostgres.database();
  const hostA = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
  });
  const hostB = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
  });
  const requesting: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  await using requests = interceptWire(async (request) => {
    if (request.url === USERCODE_URL) {
      requesting.resolve();
      await release.promise;
    }
    if (request.url === POLL_URL) return new Response(null, { status: 403 });
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    const connecting = hostA.connect('owner-a');
    await untilAborted(requesting.promise, t.signal);
    await hostB.disconnect('owner-a');
    release.resolve();
    const connected = await connecting;
    const seenOnB = await hostB.state('owner-a');
    const polls = requests.filter(({ url }) => url === POLL_URL).length;
    const retried = await hostA.connect('owner-a');

    assert.deepStrictEqual(connected, { status: 'unauthenticated' });
    assert.deepStrictEqual(seenOnB, { status: 'unauthenticated' });
    assert.equal(polls, 0);
    assert.equal(retried.status, 'pending');
  } finally {
    release.resolve();
    await hostA.cancel('owner-a');
  }
});

test('a sign-in that starts does not show over the account another host connected', async (t) => {
  await using db = await testPostgres.database();
  const hostA = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
  });
  const hostB = connectedAccounts(await openAccountStore({ pool: db.pool() }));
  const requesting: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  let codeRequests = 0;
  await using _wire = interceptWire(async (request) => {
    if (request.url === USERCODE_URL && ++codeRequests === 1) {
      requesting.resolve();
      await release.promise;
    }
    if (request.url === TOKEN_URL) return tokens('access-1', 'refresh-1');
    return deviceSignIn(request) ?? unexpected();
  });

  try {
    const connecting = hostA.connect('owner-a');
    await untilAborted(requesting.promise, t.signal);
    await hostB.signIn('owner-a');
    release.resolve();
    const connected = await connecting;

    assert.equal(connected.status, 'connected');
    assert.deepStrictEqual(await hostB.accounts.state('owner-a'), connected);
  } finally {
    release.resolve();
    await hostA.cancel('owner-a');
    await hostB.accounts.cancel('owner-a');
  }
});

type CodexAccounts = ReturnType<typeof createCodexAccounts>;

void test.each(
  [
    {
      name: 'cancel',
      end: (accounts: CodexAccounts): Promise<unknown> =>
        accounts.cancel('owner-a'),
    },
    {
      name: 'disconnect',
      end: (accounts: CodexAccounts): Promise<unknown> =>
        accounts.disconnect('owner-a'),
    },
  ],
  ({ name, end }) =>
    test(`a ${name} does not wait for a refresh on another host when a sign-in saves`, async (t) => {
      await using db = await testPostgres.database();
      const pool = db.pool();
      const store = await openAccountStore({ pool });
      const changes: CodexConnectionState[] = [];
      const hostA = createCodexAccounts({
        store,
        onChange: (_owner, state) => void changes.push(state),
      });
      const hostB = connectedAccounts(
        await openAccountStore({ pool: db.pool() }),
      );
      const refreshing: PromiseWithResolvers<void> = Promise.withResolvers();
      const release: PromiseWithResolvers<void> = Promise.withResolvers();
      const saving: PromiseWithResolvers<void> = Promise.withResolvers();
      const order: string[] = [];
      let exchanges = 0;
      await using _wire = interceptWire(async (request) => {
        if (request.url === RESPONSES_URL) return reply('hi');
        if (request.url !== TOKEN_URL) {
          return deviceSignIn(request) ?? unexpected();
        }
        if (request.body?.grant_type === 'refresh_token') {
          refreshing.resolve();
          await release.promise;
          order.push('refresh answered');
          return tokens('access-late', 'refresh-late');
        }
        exchanges++;
        if (exchanges === 1) return tokens('access-1', 'refresh-1', 30);
        // The save is the host's next store call.
        pool.once('acquire', () => saving.resolve());
        return tokens('access-2', 'refresh-2');
      });

      await hostB.signIn('owner-a');
      const asking = Promise.allSettled([ask(hostB.accounts, 'owner-a')]);
      try {
        await untilAborted(refreshing.promise, t.signal);
        await hostA.disconnect('owner-a');
        await hostA.connect('owner-a');
        await untilAborted(saving.promise, t.signal);
        await untilAborted(end(hostA), t.signal);
        order.push('ended');
        const reported = changes.at(-1);
        const ended = await store.account('codex', 'owner-a');
        release.resolve();
        await asking;

        assert.deepStrictEqual(order, ['ended', 'refresh answered']);
        // A cancel that comes after the save leaves the account connected.
        assert.deepStrictEqual(
          await hostA.state('owner-a'),
          name === 'cancel' ? reported : { status: 'unauthenticated' },
        );
        assert.deepStrictEqual(await store.account('codex', 'owner-a'), ended);
      } finally {
        release.resolve();
        await asking;
        await hostA.cancel('owner-a');
        await hostB.accounts.cancel('owner-a');
      }
    }),
);

test("a disconnect on one host wins over the first save of another host's sign-in", async (t) => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const store = await openAccountStore({ pool });
  const hostA = createCodexAccounts({ store });
  const hostB = createCodexAccounts({
    store: await openAccountStore({ pool: db.pool() }),
  });
  await using _wire = interceptWire((request) =>
    request.url === TOKEN_URL
      ? tokens('access-1', 'refresh-1')
      : (deviceSignIn(request) ?? unexpected()),
  );
  const holder = await holdFirstSave(pool);

  try {
    await hostA.connect('owner-a');
    await sessionsWaiting(pool, 1, t.signal);
    const disconnecting = hostB.disconnect('owner-a');
    await sessionsWaiting(pool, 2, t.signal);
    await holder.query('SELECT pg_advisory_unlock(9373)');
    const disconnected = await disconnecting;

    assert.deepStrictEqual(disconnected, { status: 'unauthenticated' });
    assert.equal((await store.account('codex', 'owner-a')).tokens, null);
    assert.deepStrictEqual(await hostA.state('owner-a'), {
      status: 'unauthenticated',
    });
  } finally {
    // Closes the lock too, when the test failed before it.
    holder.release(true);
    await hostA.cancel('owner-a');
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
  const storeB = await openAccountStore({ pool: db.pool() });
  const hostB = createCodexAccounts({ store: storeB });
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
    const disconnected = await storeB.account('codex', 'owner-a');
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
    assert.deepStrictEqual(
      await storeB.account('codex', 'owner-a'),
      disconnected,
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
