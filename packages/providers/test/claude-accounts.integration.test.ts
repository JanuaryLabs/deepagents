import { createClock } from '@sinonjs/fake-timers';
import { untilAborted } from '@zukhruf/async';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { test } from '@zukhruf/parameterized-test';
import { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { Msw } from '@zukhruf/testing/msw';
import { Postgres } from '@zukhruf/testing/postgres';
import { generateText } from 'ai';
import { http } from 'msw';
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';

import {
  AccountStore,
  ClaudeAuthError,
  type ClaudeConnectionState,
  createClaudeAccounts,
} from '@deepagents/providers/claude';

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

const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';

const ORIGINS = ['https://platform.claude.com', 'https://api.anthropic.com'];

interface WireRequest {
  url: string;
  authorization: string | null;
  apiKey: string | null;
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
        const body = await request.text();
        const wire: WireRequest = {
          url: request.url,
          authorization: request.headers.get('authorization'),
          apiKey: request.headers.get('x-api-key'),
          signal: request.signal,
          body:
            body && request.headers.get('content-type')?.includes('json')
              ? jsonObject.parse(JSON.parse(body))
              : undefined,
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
 * account borrows one. Mirror a fix in codex-accounts.integration.test.ts.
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
 * Mirror a fix in codex-accounts.integration.test.ts.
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
 * Takes the only connection of `pool` when it comes back after `calls` more
 * store calls, so the store's next call waits until the test releases it.
 */
function connectionAfter(pool: Pool, calls: number) {
  const taken = Promise.withResolvers<PoolClient>();
  let seen = 0;
  pool.on('release', () => {
    seen++;
    if (seen === calls) taken.resolve(pool.connect());
  });
  return taken.promise;
}

/**
 * Resolves when `count` sessions of the database wait for a lock.
 * Mirror a fix in codex-accounts.integration.test.ts.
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
 * Mirror a fix in codex-accounts.integration.test.ts.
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

function tokens(
  accessToken: string,
  refreshToken: string,
  extra: Record<string, unknown> = {},
) {
  return Response.json({
    token_type: 'Bearer',
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_in: 3600,
    scope: 'user:profile user:inference',
    account: { email_address: 'ada@example.com' },
    ...extra,
  });
}

function message(text: string) {
  return Response.json({
    id: 'msg-1',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 4 },
  });
}

function signInState(authorizationUrl: string) {
  return z.string().parse(new URL(authorizationUrl).searchParams.get('state'));
}

async function signIn(
  accounts: ReturnType<typeof createClaudeAccounts>,
  owner: string,
) {
  const pending = await accounts.connect(owner);
  assert.strictEqual(pending.status, 'pending');
  return accounts.complete(
    owner,
    `code-${owner}#${signInState(pending.authorizationUrl)}`,
  );
}

function ask(accounts: ReturnType<typeof createClaudeAccounts>, owner: string) {
  return generateText({
    model: accounts.provider(owner)('claude-sonnet-4-6'),
    prompt: 'hello',
    maxRetries: 0,
  });
}

test('signing in with the pasted code connects the account and authenticates its models', async () => {
  await using db = await testPostgres.database();
  const changes: ClaudeConnectionState[] = [];
  const accounts = createClaudeAccounts({
    clock: createClock(),
    store: await openAccountStore({ pool: db.pool() }),
    onChange: (_owner, state) => void changes.push(state),
  });
  await using requests = interceptWire((request) => {
    if (request.url === TOKEN_URL) return tokens('access-1', 'refresh-1');
    if (request.url === MESSAGES_URL) return message('hi');
    return unexpected();
  });

  const pending = await accounts.connect('owner-a');
  assert.strictEqual(pending.status, 'pending');
  const authorization = new URL(pending.authorizationUrl);
  const connected = await accounts.complete(
    'owner-a',
    `pasted-code#${signInState(pending.authorizationUrl)}`,
  );
  const result = await ask(accounts, 'owner-a');

  assert.deepStrictEqual(connected, {
    status: 'connected',
    user: { email: 'ada@example.com' },
  });
  assert.deepStrictEqual(
    changes.map((change) => change.status),
    ['pending', 'connected'],
  );
  const exchange = requests.find((request) => request.url === TOKEN_URL)?.body;
  assert.equal(exchange?.grant_type, 'authorization_code');
  assert.equal(exchange.code, 'pasted-code');
  assert.equal(exchange.state, authorization.searchParams.get('state'));
  assert.equal(exchange.client_id, authorization.searchParams.get('client_id'));
  assert.equal(
    exchange.redirect_uri,
    authorization.searchParams.get('redirect_uri'),
  );
  assert.equal(
    hash('sha256', z.string().parse(exchange.code_verifier), 'base64url'),
    authorization.searchParams.get('code_challenge'),
  );
  assert.equal(result.text, 'hi');
  const modelRequest = requests.find((request) => request.url === MESSAGES_URL);
  assert.equal(modelRequest?.authorization, 'Bearer access-1');
  assert.equal(modelRequest.apiKey, null);
  assert.equal(
    z
      .array(z.looseObject({ text: z.string() }))
      .parse(modelRequest.body?.system)[0].text,
    "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
  );
});

test('a code from another sign-in attempt keeps the sign-in pending without contacting Anthropic', async () => {
  await using db = await testPostgres.database();
  const accounts = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  await using requests = interceptWire((request) => {
    if (request.url === TOKEN_URL) return tokens('access-1', 'refresh-1');
    return unexpected();
  });

  const pending = await accounts.connect('owner-a');
  assert.strictEqual(pending.status, 'pending');
  const rejected = await accounts.complete(
    'owner-a',
    'pasted-code#other-attempt',
  );
  const accepted = await accounts.complete(
    'owner-a',
    `https://platform.claude.com/oauth/code/callback?code=pasted-code&state=${signInState(pending.authorizationUrl)}`,
  );

  assert.equal(rejected.status, 'pending');
  assert.match(rejected.message ?? '', /another sign-in attempt/);
  assert.equal(accepted.status, 'connected');
  assert.equal(requests.length, 1);
});

test('Anthropic throttling keeps the sign-in retryable', async () => {
  await using db = await testPostgres.database();
  const accounts = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  let exchanges = 0;
  await using _wire = interceptWire((request) => {
    if (request.url !== TOKEN_URL) return unexpected();
    exchanges++;
    return exchanges === 1
      ? new Response('slow down', { status: 429 })
      : tokens('access-1', 'refresh-1');
  });

  const throttled = await signIn(accounts, 'owner-a');
  const pending = await accounts.state('owner-a');
  assert.strictEqual(pending.status, 'pending');
  const connected = await accounts.complete(
    'owner-a',
    `pasted-code#${signInState(pending.authorizationUrl)}`,
  );

  assert.equal(throttled.status, 'pending');
  assert.equal(connected.status, 'connected');
});

test('a rejected code ends the sign-in without exposing the response body', async () => {
  await using db = await testPostgres.database();
  const accounts = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  await using _wire = interceptWire((request) => {
    if (request.url !== TOKEN_URL) return unexpected();
    return Response.json(
      { error: 'invalid_grant', error_description: 'secret-exchange-detail' },
      { status: 400 },
    );
  });

  const failed = await signIn(accounts, 'owner-a');
  const after = await accounts.state('owner-a');

  assert.equal(failed.status, 'error');
  assert.doesNotMatch(JSON.stringify(failed), /secret-exchange-detail/);
  assert.deepStrictEqual(after, { status: 'unauthenticated' });
});

test('disconnecting while the code exchange is in flight saves nothing', async () => {
  await using db = await testPostgres.database();
  const changes: ClaudeConnectionState[] = [];
  const accounts = createClaudeAccounts({
    clock: createClock(),
    store: await openAccountStore({ pool: db.pool() }),
    onChange: (_owner, state) => void changes.push(state),
  });
  const exchanging: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  await using _wire = interceptWire(async (request) => {
    if (request.url !== TOKEN_URL) return unexpected();
    exchanging.resolve();
    await release.promise;
    return tokens('access-1', 'refresh-1');
  });

  const completing = signIn(accounts, 'owner-a');
  await exchanging.promise;
  await accounts.disconnect('owner-a');
  release.resolve();
  const settled = await completing;

  assert.deepStrictEqual(settled, { status: 'unauthenticated' });
  assert.deepStrictEqual(await accounts.state('owner-a'), {
    status: 'unauthenticated',
  });
  assert.ok(changes.every((change) => change.status !== 'error'));
});

test('a cancel resolves after the last store call of every code exchange it ends', async (t) => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const accounts = createClaudeAccounts({
    clock: createClock(),
    store: await openAccountStore({ pool }),
  });
  const exchanging: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  let exchanges = 0;
  await using _wire = interceptWire(async (request) => {
    if (request.url !== TOKEN_URL) return unexpected();
    exchanges++;
    if (exchanges === 2) exchanging.resolve();
    await release.promise;
    return tokens('access-1', 'refresh-1');
  });
  let borrowed = 0;
  pool.on('acquire', () => {
    borrowed++;
  });

  const pending = await accounts.connect('owner-a');
  assert.strictEqual(pending.status, 'pending');
  const code = `pasted-code#${signInState(pending.authorizationUrl)}`;
  const completing = Promise.all([
    accounts.complete('owner-a', code),
    accounts.complete('owner-a', code),
  ]);
  await untilAborted(exchanging.promise, t.signal);
  await accounts.cancel('owner-a');
  const borrowedAtCancel = borrowed;
  release.resolve();
  const settled = await completing;

  assert.equal(borrowed, borrowedAtCancel);
  assert.deepStrictEqual(settled, [
    { status: 'unauthenticated' },
    { status: 'unauthenticated' },
  ]);
});

test('a disconnect resolves after the last store call of every code exchange it ends', async (t) => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const accounts = createClaudeAccounts({
    clock: createClock(),
    store: await openAccountStore({ pool }),
  });
  const exchanging: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  let exchanges = 0;
  await using _wire = interceptWire(async (request) => {
    if (request.url !== TOKEN_URL) return unexpected();
    exchanges++;
    if (exchanges === 2) exchanging.resolve();
    await release.promise;
    return tokens('access-2', 'refresh-2');
  });
  let borrowed = 0;
  pool.on('acquire', () => {
    borrowed++;
  });

  const pending = await accounts.connect('owner-a');
  assert.strictEqual(pending.status, 'pending');
  const code = `pasted-code#${signInState(pending.authorizationUrl)}`;
  const completing = Promise.all([
    accounts.complete('owner-a', code),
    accounts.complete('owner-a', code),
  ]);
  await untilAborted(exchanging.promise, t.signal);
  await accounts.disconnect('owner-a');
  const borrowedAtDisconnect = borrowed;
  release.resolve();
  const settled = await completing;

  assert.equal(borrowed, borrowedAtDisconnect);
  assert.deepStrictEqual(settled, [
    { status: 'unauthenticated' },
    { status: 'unauthenticated' },
  ]);
});

test('a cancel ends a code exchange that has not sent its code yet', async () => {
  await using db = await testPostgres.database();
  // One connection, so the store's calls reply in the order they are made.
  const pool = db.pool({ max: 1 });
  const accounts = createClaudeAccounts({
    clock: createClock(),
    store: await openAccountStore({ pool }),
  });
  await using requests = interceptWire(unexpected);
  let borrowed = 0;
  pool.on('acquire', () => {
    borrowed++;
  });

  const pending = await accounts.connect('owner-a');
  assert.strictEqual(pending.status, 'pending');
  // The refused code leaves a message, which the next one clears first.
  await accounts.complete('owner-a', 'pasted-code#other-attempt');
  const completing = accounts.complete(
    'owner-a',
    `pasted-code#${signInState(pending.authorizationUrl)}`,
  );
  await accounts.cancel('owner-a');
  const borrowedAtCancel = borrowed;
  const settled = await completing;

  assert.equal(borrowed, borrowedAtCancel);
  assert.deepStrictEqual(settled, { status: 'unauthenticated' });
  assert.equal(requests.length, 0);
});

// The store calls of a connect until it stored its row: three reads, one insert.
void test.each([0, 1, 2, 3, 4], (calls) =>
  test(`a cancel ends a sign-in that starts, after ${calls} of its store calls`, async (t) => {
    await using db = await testPostgres.database();
    // One connection, so the store's calls reply in the order they are made.
    const pool = db.pool({ max: 1 });
    const changes: string[] = [];
    const accounts = createClaudeAccounts({
      clock: createClock(),
      store: await openAccountStore({ pool }),
      onChange: (_owner, state) => void changes.push(state.status),
    });
    let borrowed = 0;
    pool.on('acquire', () => {
      borrowed++;
    });

    const called = connectionsReturned(pool, calls);
    const connecting = accounts.connect('owner-a');
    if (calls > 0) await untilAborted(called, t.signal);
    await accounts.cancel('owner-a');
    const borrowedAtCancel = borrowed;
    const connected = await connecting;

    assert.equal(borrowed, borrowedAtCancel);
    assert.deepStrictEqual(connected, { status: 'unauthenticated' });
    assert.deepStrictEqual(changes, ['unauthenticated']);
    assert.deepStrictEqual(await accounts.state('owner-a'), {
      status: 'unauthenticated',
    });
  }),
);

test('a cancel ends a sign-in that is being stored', async (t) => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const accounts = createClaudeAccounts({
    clock: createClock(),
    store: await openAccountStore({ pool }),
  });
  const writer = await pool.connect();

  try {
    // Holds back the sign-in's row, but not the reads before it.
    await writer.query(`
      BEGIN;
      INSERT INTO provider_account_sign_ins (provider, owner, state, pending, version, expires_at)
      VALUES ('claude', 'owner-a', 'other', '{}', 0, 0)`);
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
  } finally {
    // Closes its transaction too, when the test failed before the ROLLBACK.
    writer.release(true);
  }
});

test('a disconnect ends a sign-in that starts', async () => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const accounts = createClaudeAccounts({
    clock: createClock(),
    store: await openAccountStore({ pool }),
  });
  let borrowed = 0;
  pool.on('acquire', () => {
    borrowed++;
  });

  const connecting = accounts.connect('owner-a');
  await accounts.disconnect('owner-a');
  const borrowedAtDisconnect = borrowed;
  const connected = await connecting;

  assert.equal(borrowed, borrowedAtDisconnect);
  assert.deepStrictEqual(connected, { status: 'unauthenticated' });
  assert.deepStrictEqual(await accounts.state('owner-a'), {
    status: 'unauthenticated',
  });
});

test('two sign-ins of one owner that start at once leave the later one', async (t) => {
  await using db = await testPostgres.database();
  const accounts = createClaudeAccounts({
    clock: createClock(),
    // With one connection the later call always stops the earlier before that one reports.
    store: await openAccountStore({ pool: db.pool({ max: 1 }) }),
  });

  const [earlier, later] = await untilAborted(
    Promise.all([accounts.connect('owner-a'), accounts.connect('owner-a')]),
    t.signal,
  );

  assert.deepStrictEqual(earlier, { status: 'unauthenticated' });
  assert.equal(later.status, 'pending');
  assert.deepStrictEqual(await accounts.state('owner-a'), later);
});

test('a read that finds the old sign-in expired does not end the one that replaces it', async () => {
  await using db = await testPostgres.database();
  const clock = createClock();
  const accounts = createClaudeAccounts({
    clock,
    store: await openAccountStore({ pool: db.pool({ max: 1 }) }),
  });

  await accounts.connect('owner-a');
  await clock.tickAsync(10 * 60 * 1000);
  const [, replaced] = await Promise.all([
    accounts.state('owner-a'),
    accounts.connect('owner-a'),
  ]);

  assert.equal(replaced.status, 'pending');
  assert.deepStrictEqual(await accounts.state('owner-a'), replaced);
});

test('a read that finds a sign-in expired leaves the one that another host stored since', async (t) => {
  await using db = await testPostgres.database();
  const clock = createClock();
  const pool = db.pool({ max: 1 });
  const hostA = createClaudeAccounts({
    clock,
    store: await openAccountStore({ pool }),
  });
  const hostB = createClaudeAccounts({
    clock,
    store: await openAccountStore({ pool: db.pool() }),
  });

  await hostA.connect('owner-a');
  await clock.tickAsync(10 * 60 * 1000);
  const taken = connectionAfter(pool, 1);
  const reading = hostA.state('owner-a');
  const connection = await untilAborted(taken, t.signal);
  const replaced = await hostB
    .connect('owner-a')
    .finally(() => connection.release());
  const read = await reading;

  assert.equal(replaced.status, 'pending');
  assert.deepStrictEqual(read, replaced);
  assert.deepStrictEqual(await hostB.state('owner-a'), replaced);
});

test('a code for an expired sign-in leaves the one that another host stored since', async (t) => {
  await using db = await testPostgres.database();
  const clock = createClock();
  const pool = db.pool({ max: 1 });
  const hostA = createClaudeAccounts({
    clock,
    store: await openAccountStore({ pool }),
  });
  const hostB = createClaudeAccounts({
    clock,
    store: await openAccountStore({ pool: db.pool() }),
  });

  const expired = await hostA.connect('owner-a');
  assert.strictEqual(expired.status, 'pending');
  await clock.tickAsync(10 * 60 * 1000);
  const taken = connectionAfter(pool, 1);
  const completing = hostA.complete(
    'owner-a',
    `pasted-code#${signInState(expired.authorizationUrl)}`,
  );
  const connection = await untilAborted(taken, t.signal);
  const replaced = await hostB
    .connect('owner-a')
    .finally(() => connection.release());
  const completed = await completing;

  assert.equal(replaced.status, 'pending');
  assert.deepStrictEqual(completed, replaced);
  assert.deepStrictEqual(await hostB.state('owner-a'), replaced);
});

test('a sign-in that starts leaves the one that another host stored since', async (t) => {
  await using db = await testPostgres.database();
  const pool = db.pool({ max: 1 });
  const hostA = createClaudeAccounts({
    clock: createClock(),
    store: await openAccountStore({ pool }),
  });
  const hostB = createClaudeAccounts({
    clock: createClock(),
    store: await openAccountStore({ pool: db.pool() }),
  });

  // The host's three reads find no sign-in.
  const taken = connectionAfter(pool, 3);
  const connecting = hostA.connect('owner-a');
  const connection = await untilAborted(taken, t.signal);
  const stored = await hostB
    .connect('owner-a')
    .finally(() => connection.release());
  const connected = await connecting;

  assert.equal(stored.status, 'pending');
  assert.deepStrictEqual(connected, stored);
  assert.deepStrictEqual(await hostB.state('owner-a'), stored);
});

// The store calls of a connect before it stores its row: three reads.
void test.each([1, 2, 3], (calls) =>
  test(`a sign-in that starts does not show after another host disconnected, after ${calls} of its reads`, async (t) => {
    await using db = await testPostgres.database();
    const pool = db.pool({ max: 1 });
    const hostA = createClaudeAccounts({
      clock: createClock(),
      store: await openAccountStore({ pool }),
    });
    const hostB = createClaudeAccounts({
      clock: createClock(),
      store: await openAccountStore({ pool: db.pool() }),
    });
    await using _wire = interceptWire((request) =>
      request.url === TOKEN_URL
        ? tokens('access-1', 'refresh-1')
        : unexpected(),
    );

    const taken = connectionAfter(pool, calls);
    const connecting = hostA.connect('owner-a');
    const connection = await untilAborted(taken, t.signal);
    await hostB.disconnect('owner-a').finally(() => connection.release());
    const connected = await connecting;
    const seenOnB = await hostB.state('owner-a');
    const retried = await signIn(hostB, 'owner-a');

    assert.deepStrictEqual(connected, { status: 'unauthenticated' });
    assert.deepStrictEqual(seenOnB, { status: 'unauthenticated' });
    assert.equal(retried.status, 'connected');
  }),
);

void test.each([1, 2, 3], (calls) =>
  test(`a sign-in that starts does not show over the account another host connected, after ${calls} of its reads`, async (t) => {
    await using db = await testPostgres.database();
    const pool = db.pool({ max: 1 });
    const hostA = createClaudeAccounts({
      clock: createClock(),
      store: await openAccountStore({ pool }),
    });
    const hostB = createClaudeAccounts({
      clock: createClock(),
      store: await openAccountStore({ pool: db.pool() }),
    });
    await using _wire = interceptWire((request) =>
      request.url === TOKEN_URL
        ? tokens('access-1', 'refresh-1')
        : unexpected(),
    );

    const taken = connectionAfter(pool, calls);
    const connecting = hostA.connect('owner-a');
    const connection = await untilAborted(taken, t.signal);
    const signedIn = await signIn(hostB, 'owner-a').finally(() =>
      connection.release(),
    );
    const connected = await connecting;

    assert.equal(signedIn.status, 'connected');
    assert.deepStrictEqual(connected, signedIn);
    assert.deepStrictEqual(await hostB.state('owner-a'), signedIn);
  }),
);

test('a sign-in stored while another host saves its own does not show over the account', async (t) => {
  await using db = await testPostgres.database();
  const pool = db.pool({ max: 1 });
  const watcher = db.pool();
  const hostA = createClaudeAccounts({
    clock: createClock(),
    store: await openAccountStore({ pool }),
  });
  const hostB = createClaudeAccounts({
    clock: createClock(),
    store: await openAccountStore({ pool: db.pool() }),
  });
  await using _wire = interceptWire((request) =>
    request.url === TOKEN_URL ? tokens('access-1', 'refresh-1') : unexpected(),
  );
  const holder = await holdFirstSave(watcher);

  try {
    const taken = connectionAfter(pool, 3);
    const connecting = hostA.connect('owner-a');
    const connection = await untilAborted(taken, t.signal);
    const signingIn = signIn(hostB, 'owner-a');
    await sessionsWaiting(watcher, 1, t.signal).finally(() =>
      connection.release(),
    );
    // The row of the sign-in that the save ends holds back the new one.
    await sessionsWaiting(watcher, 2, t.signal);
    await holder.query('SELECT pg_advisory_unlock(9373)');
    const signedIn = await signingIn;
    const connected = await connecting;

    assert.equal(signedIn.status, 'connected');
    assert.deepStrictEqual(connected, signedIn);
    assert.deepStrictEqual(await hostB.state('owner-a'), signedIn);
  } finally {
    holder.release(true);
  }
});

type ClaudeAccounts = ReturnType<typeof createClaudeAccounts>;

const ENDINGS = [
  {
    name: 'cancel',
    end: (accounts: ClaudeAccounts): Promise<unknown> =>
      accounts.cancel('owner-a'),
  },
  {
    name: 'disconnect',
    end: (accounts: ClaudeAccounts): Promise<unknown> =>
      accounts.disconnect('owner-a'),
  },
];

void test.each(ENDINGS, ({ name, end }) =>
  test(`a ${name} ends a code exchange that starts before its delete lands`, async (t) => {
    await using db = await testPostgres.database();
    const pool = db.pool();
    const accounts = createClaudeAccounts({
      clock: createClock(),
      store: await openAccountStore({ pool }),
    });
    const exchanging: PromiseWithResolvers<void> = Promise.withResolvers();
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    await using _wire = interceptWire(async (request) => {
      if (request.url !== TOKEN_URL) return unexpected();
      exchanging.resolve();
      await release.promise;
      return tokens('access-1', 'refresh-1');
    });
    let borrowed = 0;
    pool.on('acquire', () => {
      borrowed++;
    });
    const pending = await accounts.connect('owner-a');
    assert.strictEqual(pending.status, 'pending');
    const writer = await pool.connect();

    try {
      // Holds back the delete, but not the reads.
      await writer.query(
        'BEGIN; LOCK TABLE provider_account_sign_ins IN SHARE MODE',
      );
      const ending = end(accounts);
      await sessionsWaiting(pool, 1, t.signal);
      const completing = accounts.complete(
        'owner-a',
        `pasted-code#${signInState(pending.authorizationUrl)}`,
      );
      await untilAborted(exchanging.promise, t.signal);
      await writer.query('COMMIT');
      await ending;
      const borrowedAtEnd = borrowed;
      release.resolve();
      const completed = await completing;

      assert.equal(borrowed, borrowedAtEnd);
      assert.deepStrictEqual(completed, { status: 'unauthenticated' });
    } finally {
      release.resolve();
      writer.release(true);
    }
  }),
);

test('a cancel while the token reply is read reports the current state', async (t) => {
  await using db = await testPostgres.database();
  const changes: string[] = [];
  const accounts = createClaudeAccounts({
    clock: createClock(),
    store: await openAccountStore({ pool: db.pool() }),
    onChange: (_owner, state) => void changes.push(state.status),
  });
  const reading: PromiseWithResolvers<void> = Promise.withResolvers();
  await using _wire = interceptWire(({ url, signal }) => {
    if (url !== TOKEN_URL) return unexpected();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          // As the network does it: an abort also ends a reply that is being read.
          signal.addEventListener('abort', () =>
            controller.error(signal.reason),
          );
        },
        pull(controller) {
          controller.enqueue(new TextEncoder().encode('{"access_token":'));
          reading.resolve();
          return new Promise<never>(() => {});
        },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  });

  const completing = Promise.allSettled([signIn(accounts, 'owner-a')]);
  await untilAborted(reading.promise, t.signal);
  // The reply reaches the exchange in the same turn of the event loop.
  await nextTurn();
  await accounts.cancel('owner-a');
  const [completed] = await untilAborted(completing, t.signal);

  assert.deepStrictEqual(completed, {
    status: 'fulfilled',
    value: { status: 'unauthenticated' },
  });
  assert.deepStrictEqual(changes, ['pending', 'unauthenticated']);
});

void test.each(ENDINGS, ({ name, end }) =>
  test(`a ${name} does not wait for a refresh on another host when a sign-in saves`, async (t) => {
    await using db = await testPostgres.database();
    const pool = db.pool();
    const store = await openAccountStore({ pool });
    const hostA = createClaudeAccounts({ store, clock: createClock() });
    const hostB = createClaudeAccounts({
      store: await openAccountStore({ pool: db.pool() }),
      clock: createClock(),
    });
    const refreshing: PromiseWithResolvers<void> = Promise.withResolvers();
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const saving: PromiseWithResolvers<void> = Promise.withResolvers();
    const order: string[] = [];
    await using _wire = interceptWire(async ({ url, body }) => {
      if (url === MESSAGES_URL) return message('hi');
      if (url !== TOKEN_URL) return unexpected();
      if (body?.grant_type === 'refresh_token') {
        refreshing.resolve();
        await release.promise;
        order.push('refresh answered');
        return tokens('access-late', 'refresh-late');
      }
      if (body?.code !== 'second-code') {
        return tokens('access-1', 'refresh-1', { expires_in: 30 });
      }
      // The save is the host's next store call.
      pool.once('acquire', () => saving.resolve());
      return tokens('access-2', 'refresh-2');
    });

    await signIn(hostB, 'owner-a');
    const asking = Promise.allSettled([ask(hostB, 'owner-a')]);
    try {
      await untilAborted(refreshing.promise, t.signal);
      await hostA.disconnect('owner-a');
      const pending = await hostA.connect('owner-a');
      assert.strictEqual(pending.status, 'pending');
      const completing = hostA.complete(
        'owner-a',
        `second-code#${signInState(pending.authorizationUrl)}`,
      );
      await untilAborted(saving.promise, t.signal);
      await untilAborted(end(hostA), t.signal);
      order.push('ended');
      const completed = await completing;
      const ended = await store.account('claude', 'owner-a');
      release.resolve();
      await asking;

      assert.deepStrictEqual(order, ['ended', 'refresh answered']);
      // A cancel that comes after the save leaves the account connected.
      assert.deepStrictEqual(
        await hostA.state('owner-a'),
        name === 'cancel' ? completed : { status: 'unauthenticated' },
      );
      assert.deepStrictEqual(await store.account('claude', 'owner-a'), ended);
    } finally {
      release.resolve();
      await asking;
    }
  }),
);

void test.each(ENDINGS, ({ name, end }) =>
  test(`a ${name} ends a code exchange that reads the profile`, async (t) => {
    await using db = await testPostgres.database();
    const pool = db.pool();
    const accounts = createClaudeAccounts({
      store: await openAccountStore({ pool }),
      clock: createClock(),
    });
    const profileOfA = Promise.withResolvers<AbortSignal>();
    const profileOfB = Promise.withResolvers<AbortSignal>();
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    await using _wire = interceptWire(async (request) => {
      if (request.url === TOKEN_URL) {
        const owner = String(request.body?.code).replace('code-', '');
        return tokens(`access-${owner}`, `refresh-${owner}`, {
          account: undefined,
        });
      }
      if (request.url !== PROFILE_URL) return unexpected();
      const profile =
        request.authorization === 'Bearer access-owner-a'
          ? profileOfA
          : profileOfB;
      profile.resolve(request.signal);
      await release.promise;
      return Response.json({ account: { email: 'ada@example.com' } });
    });
    let borrowed = 0;
    pool.on('acquire', () => {
      borrowed++;
    });

    const other = signIn(accounts, 'owner-b');
    try {
      const otherProfile = await untilAborted(profileOfB.promise, t.signal);
      const completing = signIn(accounts, 'owner-a');
      await untilAborted(profileOfA.promise, t.signal);
      await untilAborted(end(accounts), t.signal);
      // The other owner's request is older, so its time limit ends it first.
      const reachedTheLimit = otherProfile.aborted;
      const borrowedAtEnd = borrowed;
      const completed = await completing;

      assert.equal(reachedTheLimit, false);
      assert.equal(borrowed, borrowedAtEnd);
      assert.deepStrictEqual(completed, { status: 'connected', user: null });
    } finally {
      release.resolve();
      await Promise.allSettled([other]);
    }
  }),
);

test('a code exchange that reads the profile does not wait for a refresh on another host', async (t) => {
  await using db = await testPostgres.database();
  const store = await openAccountStore({ pool: db.pool() });
  const hostA = createClaudeAccounts({ store, clock: createClock() });
  const hostB = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  const user = { email: 'ada@example.com' };
  const refreshing: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  await using _wire = interceptWire(async ({ url, body }) => {
    if (url === MESSAGES_URL) return message('hi');
    if (url === PROFILE_URL) return Response.json({ account: user });
    if (url !== TOKEN_URL) return unexpected();
    if (body?.grant_type === 'refresh_token') {
      refreshing.resolve();
      await release.promise;
      return tokens('access-late', 'refresh-late');
    }
    return body?.code === 'second-code'
      ? tokens('access-2', 'refresh-2', { account: undefined })
      : tokens('access-1', 'refresh-1', { expires_in: 30 });
  });

  await signIn(hostB, 'owner-a');
  const asking = Promise.allSettled([ask(hostB, 'owner-a')]);
  try {
    await untilAborted(refreshing.promise, t.signal);
    await hostA.disconnect('owner-a');
    const pending = await hostA.connect('owner-a');
    assert.strictEqual(pending.status, 'pending');
    const completed = await untilAborted(
      hostA.complete(
        'owner-a',
        `second-code#${signInState(pending.authorizationUrl)}`,
      ),
      t.signal,
    );
    release.resolve();
    await asking;
    const read = await hostA.state('owner-a');
    const { tokens: stored } = await store.account('claude', 'owner-a');

    assert.deepStrictEqual(completed, { status: 'connected', user });
    assert.deepStrictEqual(read, { status: 'connected', user });
    // The read after the refresh saves the user.
    assert.partialDeepStrictEqual(stored, { accessToken: 'access-2', user });
  } finally {
    release.resolve();
    await asking;
  }
});

test('a code exchange that reads the profile reports a disconnect on another host that refreshes', async (t) => {
  await using db = await testPostgres.database();
  const store = await openAccountStore({ pool: db.pool() });
  const reported: ClaudeConnectionState[] = [];
  const hostA = createClaudeAccounts({
    store,
    clock: createClock(),
    onChange: (_owner, state) => {
      reported.push(state);
    },
  });
  const hostB = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  const refreshing: PromiseWithResolvers<void> = Promise.withResolvers();
  const releaseRefresh: PromiseWithResolvers<void> = Promise.withResolvers();
  const readingProfile: PromiseWithResolvers<void> = Promise.withResolvers();
  const releaseProfile: PromiseWithResolvers<void> = Promise.withResolvers();
  await using _wire = interceptWire(async ({ url, body }) => {
    if (url === PROFILE_URL) {
      readingProfile.resolve();
      await releaseProfile.promise;
      return Response.json({ account: { email: 'ada@example.com' } });
    }
    if (url !== TOKEN_URL) return unexpected();
    if (body?.grant_type === 'refresh_token') {
      refreshing.resolve();
      await releaseRefresh.promise;
      return tokens('access-late', 'refresh-late');
    }
    return body?.code === 'second-code'
      ? tokens('access-2', 'refresh-2', { account: undefined })
      : tokens('access-1', 'refresh-1', { expires_in: 30 });
  });

  await signIn(hostB, 'owner-a');
  const asking = Promise.allSettled([ask(hostB, 'owner-a')]);
  try {
    await untilAborted(refreshing.promise, t.signal);
    await hostB.disconnect('owner-a');
    const pending = await hostA.connect('owner-a');
    assert.strictEqual(pending.status, 'pending');
    const completing = hostA.complete(
      'owner-a',
      `second-code#${signInState(pending.authorizationUrl)}`,
    );
    await untilAborted(readingProfile.promise, t.signal);
    await hostB.disconnect('owner-a');
    releaseProfile.resolve();
    // The refresh still holds the owner's lock when the call reports.
    const completed = await untilAborted(completing, t.signal);
    const { tokens: stored } = await store.account('claude', 'owner-a');

    assert.deepStrictEqual(completed, { status: 'unauthenticated' });
    assert.deepStrictEqual(reported, [pending, { status: 'unauthenticated' }]);
    assert.equal(stored, null);
  } finally {
    releaseProfile.resolve();
    releaseRefresh.resolve();
    await asking;
  }
});

test("a disconnect on one host wins over the first save of another host's sign-in", async (t) => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const store = await openAccountStore({ pool });
  const hostA = createClaudeAccounts({ store, clock: createClock() });
  const hostB = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  await using _wire = interceptWire((request) =>
    request.url === TOKEN_URL ? tokens('access-1', 'refresh-1') : unexpected(),
  );
  const holder = await holdFirstSave(pool);

  try {
    const completing = signIn(hostA, 'owner-a');
    await sessionsWaiting(pool, 1, t.signal);
    const disconnecting = hostB.disconnect('owner-a');
    await sessionsWaiting(pool, 2, t.signal);
    await holder.query('SELECT pg_advisory_unlock(9373)');
    const [, disconnected] = await Promise.all([completing, disconnecting]);

    assert.deepStrictEqual(disconnected, { status: 'unauthenticated' });
    assert.equal((await store.account('claude', 'owner-a')).tokens, null);
    assert.deepStrictEqual(await hostA.state('owner-a'), {
      status: 'unauthenticated',
    });
  } finally {
    holder.release(true);
  }
});

test('concurrent requests on an expiring token refresh once and keep the account connected', async (t) => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const accounts = createClaudeAccounts({
    store: await openAccountStore({ pool }),
    clock: createClock(),
  });
  let validRefreshToken = 'refresh-1';
  let refreshes = 0;
  const overlapping: PromiseWithResolvers<void> = Promise.withResolvers();
  await using requests = interceptWire(async (request) => {
    if (
      request.url === TOKEN_URL &&
      request.body?.grant_type === 'authorization_code'
    ) {
      return tokens('access-1', 'refresh-1', { expires_in: 30 });
    }
    if (request.url === TOKEN_URL) {
      refreshes++;
      // Anthropic rotates refresh tokens: a second use of the old one fails.
      if (request.body?.refresh_token !== validRefreshToken) {
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      validRefreshToken = 'refresh-2';
      await overlapping.promise;
      return tokens('access-2', 'refresh-2');
    }
    if (request.url === MESSAGES_URL) return message('hi');
    return unexpected();
  });

  await signIn(accounts, 'owner-a');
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
      .filter((request) => request.url === MESSAGES_URL)
      .map((request) => request.authorization),
    ['Bearer access-2', 'Bearer access-2', 'Bearer access-2'],
  );
  assert.equal((await accounts.state('owner-a')).status, 'connected');
});

test('a revoked refresh token disconnects the account and reports it', async () => {
  await using db = await testPostgres.database();
  const changes: ClaudeConnectionState[] = [];
  const accounts = createClaudeAccounts({
    clock: createClock(),
    store: await openAccountStore({ pool: db.pool() }),
    onChange: (_owner, state) => void changes.push(state),
  });
  await using _wire = interceptWire((request) => {
    if (
      request.url === TOKEN_URL &&
      request.body?.grant_type === 'authorization_code'
    ) {
      return tokens('access-1', 'refresh-1', { expires_in: 30 });
    }
    if (request.url === TOKEN_URL) {
      return Response.json(
        { error: 'invalid_grant', error_description: 'secret-refresh-detail' },
        { status: 400 },
      );
    }
    return unexpected();
  });

  await signIn(accounts, 'owner-a');
  const failure = await ask(accounts, 'owner-a').catch(
    (error: unknown) => error,
  );

  assert.ok(failure instanceof ClaudeAuthError);
  assert.equal(failure.code, 'refresh-token-invalid');
  assert.doesNotMatch(failure.message, /secret-refresh-detail/);
  assert.deepStrictEqual(await accounts.state('owner-a'), {
    status: 'unauthenticated',
  });
  assert.deepStrictEqual(changes.at(-1), { status: 'unauthenticated' });
});

test('a revoked refresh token fails the request only after reporting the disconnect', async (t) => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const changes: ClaudeConnectionState[] = [];
  const clock = createClock();
  const accounts = createClaudeAccounts({
    clock,
    store: await openAccountStore({ pool }),
    onChange: (_owner, state) => void changes.push(state),
  });
  // Another session holds the sign-in table, so reading the state to report waits.
  const reader = await pool.connect();
  try {
    await using _wire = interceptWire(async (request) => {
      if (
        request.url === TOKEN_URL &&
        request.body?.grant_type === 'authorization_code'
      ) {
        return tokens('access-1', 'refresh-1', { expires_in: 30 });
      }
      if (request.url === TOKEN_URL) {
        await reader.query(
          'BEGIN; LOCK TABLE provider_account_sign_ins IN ACCESS EXCLUSIVE MODE',
        );
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      return unexpected();
    });
    await signIn(accounts, 'owner-a');

    let settled = false;
    const failing = ask(accounts, 'owner-a')
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await waitFor(
      async () => {
        const waiting = await pool.query(
          `SELECT 1 FROM pg_locks
           WHERE relation = 'provider_account_sign_ins'::regclass AND NOT granted`,
        );
        assert.equal(waiting.rowCount, 1);
      },
      { signal: t.signal },
    );
    // The report is seen waiting in the database, so a request that did not
    // wait for it has settled by now. The hour on the accounts' clock ends any
    // limit that they set on that wait.
    await clock.tickAsync(3_600_000);
    await nextTurn();
    const settledWhileReportWaits = settled;
    await reader.query('COMMIT');
    const failure = await failing;

    assert.equal(settledWhileReportWaits, false);
    assert.ok(failure instanceof ClaudeAuthError);
    assert.equal(failure.code, 'refresh-token-invalid');
    assert.deepStrictEqual(changes.at(-1), { status: 'unauthenticated' });
  } finally {
    reader.release();
  }
});

test('a failed refresh keeps the account and hides the token endpoint body', async () => {
  await using db = await testPostgres.database();
  const accounts = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  let refreshes = 0;
  await using _wire = interceptWire((request) => {
    if (
      request.url === TOKEN_URL &&
      request.body?.grant_type === 'authorization_code'
    ) {
      return tokens('access-1', 'refresh-1', { expires_in: 30 });
    }
    if (request.url === TOKEN_URL) {
      refreshes++;
      return refreshes === 1
        ? new Response('secret-outage-detail', { status: 503 })
        : tokens('access-2', 'refresh-2');
    }
    if (request.url === MESSAGES_URL) return message('recovered');
    return unexpected();
  });

  await signIn(accounts, 'owner-a');
  const failure = await ask(accounts, 'owner-a').catch(
    (error: unknown) => error,
  );
  const retried = await ask(accounts, 'owner-a');

  assert.ok(failure instanceof ClaudeAuthError);
  assert.equal(failure.code, 'refresh-failed');
  assert.doesNotMatch(failure.message, /secret-outage-detail/);
  assert.equal(retried.text, 'recovered');
});

test('a rejected access token is refreshed once and the request retried', async () => {
  await using db = await testPostgres.database();
  const accounts = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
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
    if (request.url === MESSAGES_URL) {
      return request.authorization === 'Bearer access-1'
        ? Response.json({ type: 'error' }, { status: 401 })
        : message('after refresh');
    }
    return unexpected();
  });

  await signIn(accounts, 'owner-a');
  const result = await ask(accounts, 'owner-a');

  assert.equal(result.text, 'after refresh');
  assert.equal(refreshes, 1);
  assert.deepStrictEqual(
    requests
      .filter((request) => request.url === MESSAGES_URL)
      .map((request) => request.authorization),
    ['Bearer access-1', 'Bearer access-2'],
  );
  assert.equal((await accounts.state('owner-a')).status, 'connected');
});

test('a request aborted while another request refreshes the token stops waiting for that refresh', async (t) => {
  await using db = await testPostgres.database();
  const accounts = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  const refreshing: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  let refreshes = 0;
  await using requests = interceptWire(async (request) => {
    if (
      request.url === TOKEN_URL &&
      request.body?.grant_type === 'authorization_code'
    ) {
      return tokens('access-1', 'refresh-1', { expires_in: 30 });
    }
    if (request.url === TOKEN_URL) {
      refreshes++;
      refreshing.resolve();
      await release.promise;
      return tokens('access-2', 'refresh-2');
    }
    if (request.url === MESSAGES_URL) return message('hi');
    return unexpected();
  });

  await signIn(accounts, 'owner-a');
  const refreshingRequest = ask(accounts, 'owner-a');
  try {
    await refreshing.promise;
    const controller = new AbortController();
    const waitingRequest = generateText({
      model: accounts.provider('owner-a')('claude-sonnet-4-6'),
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
    await Promise.allSettled([refreshingRequest]);
  }

  assert.equal((await refreshingRequest).text, 'hi');
  assert.equal(refreshes, 1);
  assert.deepStrictEqual(
    requests
      .filter((request) => request.url === MESSAGES_URL)
      .map((request) => request.authorization),
    ['Bearer access-2'],
  );
  assert.equal((await accounts.state('owner-a')).status, 'connected');
});

test('a retry aborted while another retry refreshes a rejected token stops waiting for that refresh', async (t) => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const accounts = createClaudeAccounts({
    store: await openAccountStore({ pool }),
    clock: createClock(),
  });
  const waitingAtApi: PromiseWithResolvers<void> = Promise.withResolvers();
  const rejectWaiting: PromiseWithResolvers<void> = Promise.withResolvers();
  const refreshing: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  let refreshes = 0;
  await using _wire = interceptWire(async (request) => {
    if (
      request.url === TOKEN_URL &&
      request.body?.grant_type === 'authorization_code'
    ) {
      return tokens('access-1', 'refresh-1');
    }
    if (request.url === TOKEN_URL) {
      refreshes++;
      refreshing.resolve();
      await release.promise;
      return tokens('access-2', 'refresh-2');
    }
    if (request.url === MESSAGES_URL) {
      if (request.authorization !== 'Bearer access-1') {
        return message('after refresh');
      }
      // The waiting request reaches the API before the other one, so its
      // retry starts while the other retry already refreshes.
      if (JSON.stringify(request.body).includes('waiting')) {
        waitingAtApi.resolve();
        await rejectWaiting.promise;
      }
      return Response.json({ type: 'error' }, { status: 401 });
    }
    return unexpected();
  });

  await signIn(accounts, 'owner-a');
  const controller = new AbortController();
  const waitingRequest = generateText({
    model: accounts.provider('owner-a')('claude-sonnet-4-6'),
    prompt: 'waiting',
    maxRetries: 0,
    abortSignal: controller.signal,
  });
  await waitingAtApi.promise;
  const refreshingRequest = ask(accounts, 'owner-a');
  try {
    await refreshing.promise;
    const accountRead = connectionsReturned(pool, 1);
    rejectWaiting.resolve();
    // The retry reads the account and then joins the line for the refresh in
    // the same turn of the event loop.
    await untilAborted(accountRead, t.signal);
    await nextTurn();
    controller.abort();
    await untilAborted(
      assert.rejects(waitingRequest, { name: 'AbortError' }),
      t.signal,
    );
  } finally {
    rejectWaiting.resolve();
    release.resolve();
    await Promise.allSettled([refreshingRequest]);
  }

  assert.equal((await refreshingRequest).text, 'after refresh');
  assert.equal(refreshes, 1);
  assert.equal((await accounts.state('owner-a')).status, 'connected');
});

test('an access token still rejected after refresh fails the request but keeps the account', async () => {
  await using db = await testPostgres.database();
  const accounts = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  await using _wire = interceptWire((request) => {
    if (
      request.url === TOKEN_URL &&
      request.body?.grant_type === 'authorization_code'
    ) {
      return tokens('access-1', 'refresh-1');
    }
    if (request.url === TOKEN_URL) return tokens('access-2', 'refresh-2');
    if (request.url === MESSAGES_URL) {
      return Response.json({ type: 'error' }, { status: 401 });
    }
    return unexpected();
  });

  await signIn(accounts, 'owner-a');
  const failure = await ask(accounts, 'owner-a').catch(
    (error: unknown) => error,
  );

  assert.ok(failure instanceof ClaudeAuthError);
  assert.equal(failure.code, 'access-token-invalid');
  assert.equal((await accounts.state('owner-a')).status, 'connected');
});

test('a refresh finishing after a disconnect cannot reconnect the account', async () => {
  await using db = await testPostgres.database();
  const accounts = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  const refreshing: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  await using _wire = interceptWire(async (request) => {
    if (
      request.url === TOKEN_URL &&
      request.body?.grant_type === 'authorization_code'
    ) {
      return tokens('access-1', 'refresh-1', { expires_in: 30 });
    }
    if (request.url === TOKEN_URL) {
      refreshing.resolve();
      await release.promise;
      return tokens('access-2', 'refresh-2');
    }
    return unexpected();
  });

  await signIn(accounts, 'owner-a');
  const asking = ask(accounts, 'owner-a').catch((error: unknown) => error);
  await refreshing.promise;
  await accounts.disconnect('owner-a');
  release.resolve();
  const failure = await asking;

  assert.ok(failure instanceof ClaudeAuthError);
  assert.equal(failure.code, 'not-connected');
  assert.deepStrictEqual(await accounts.state('owner-a'), {
    status: 'unauthenticated',
  });
});

test('models are listed across every page for the connected account', async () => {
  await using db = await testPostgres.database();
  const accounts = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  await using requests = interceptWire((request) => {
    if (request.url === TOKEN_URL) return tokens('access-1', 'refresh-1');
    const url = new URL(request.url);
    if (url.origin + url.pathname !== 'https://api.anthropic.com/v1/models') {
      return unexpected();
    }
    return url.searchParams.get('after_id') === 'claude-sonnet-5-5'
      ? Response.json({
          data: [{ type: 'model', id: 'claude-haiku-4-5-20251001' }],
          has_more: false,
          first_id: 'claude-haiku-4-5-20251001',
          last_id: 'claude-haiku-4-5-20251001',
        })
      : Response.json({
          data: [
            { type: 'model', id: 'claude-opus-5-5' },
            { type: 'model', id: 'claude-sonnet-5-5' },
          ],
          has_more: true,
          first_id: 'claude-opus-5-5',
          last_id: 'claude-sonnet-5-5',
        });
  });

  await signIn(accounts, 'owner-a');
  const models = await accounts.listModels('owner-a');

  assert.deepStrictEqual(models, [
    'claude-opus-5-5',
    'claude-sonnet-5-5',
    'claude-haiku-4-5-20251001',
  ]);
  assert.ok(
    requests
      .filter((request) =>
        request.url.startsWith('https://api.anthropic.com/v1/models'),
      )
      .every((request) => request.authorization === 'Bearer access-1'),
  );
});

test('a profile outage keeps the connection and a later read fills in the identity', async () => {
  await using db = await testPostgres.database();
  const accounts = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  let profileAvailable = false;
  await using requests = interceptWire((request) => {
    if (request.url === TOKEN_URL) {
      return tokens('access-1', 'refresh-1', { account: undefined });
    }
    if (request.url === PROFILE_URL) {
      return profileAvailable
        ? Response.json({
            account: { email: 'ada@example.com', display_name: 'Ada' },
            organization: { name: 'Analytical Engines' },
          })
        : new Response('unavailable', { status: 503 });
    }
    return unexpected();
  });

  const duringOutage = await signIn(accounts, 'owner-a');
  profileAvailable = true;
  const recovered = await accounts.state('owner-a');

  assert.deepStrictEqual(duringOutage, { status: 'connected', user: null });
  assert.deepStrictEqual(recovered, {
    status: 'connected',
    user: { email: 'ada@example.com', name: 'Ada' },
  });
  assert.equal(
    requests.findLast((request) => request.url === PROFILE_URL)?.authorization,
    'Bearer access-1',
  );
});

test('each owner authenticates with its own account', async () => {
  await using db = await testPostgres.database();
  const accounts = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  await using requests = interceptWire((request) => {
    if (request.url === TOKEN_URL) {
      const owner = String(request.body?.code).replace('code-', '');
      return tokens(`access-${owner}`, `refresh-${owner}`);
    }
    if (request.url === MESSAGES_URL) return message('hi');
    return unexpected();
  });

  await signIn(accounts, 'owner-a');
  await signIn(accounts, 'owner-b');
  await ask(accounts, 'owner-a');
  await ask(accounts, 'owner-b');
  await accounts.disconnect('owner-a');

  assert.deepStrictEqual(
    requests
      .filter((request) => request.url === MESSAGES_URL)
      .map((request) => request.authorization),
    ['Bearer access-owner-a', 'Bearer access-owner-b'],
  );
  assert.deepStrictEqual(await accounts.state('owner-a'), {
    status: 'unauthenticated',
  });
  assert.equal((await accounts.state('owner-b')).status, 'connected');
});

test('owners sign in independently at the same time', async () => {
  await using db = await testPostgres.database();
  const accounts = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  await using _wire = interceptWire((request) => {
    if (request.url !== TOKEN_URL) return unexpected();
    const owner = String(request.body?.code).replace('code-', '');
    return tokens(`access-${owner}`, `refresh-${owner}`, {
      account: { email_address: `${owner}@example.com` },
    });
  });

  const first = await accounts.connect('owner-a');
  const second = await accounts.connect('owner-b');
  assert.strictEqual(first.status, 'pending');
  assert.strictEqual(second.status, 'pending');
  const connectedB = await accounts.complete(
    'owner-b',
    `code-owner-b#${signInState(second.authorizationUrl)}`,
  );
  const connectedA = await accounts.complete(
    'owner-a',
    `code-owner-a#${signInState(first.authorizationUrl)}`,
  );

  assert.deepStrictEqual(connectedA, {
    status: 'connected',
    user: { email: 'owner-a@example.com' },
  });
  assert.deepStrictEqual(connectedB, {
    status: 'connected',
    user: { email: 'owner-b@example.com' },
  });
});

test("disconnecting one owner does not disturb another owner's refresh", async () => {
  await using db = await testPostgres.database();
  const accounts = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  const refreshing: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  let validRefreshToken = 'refresh-owner-b';
  let refreshes = 0;
  await using _wire = interceptWire(async (request) => {
    if (
      request.url === TOKEN_URL &&
      request.body?.grant_type === 'authorization_code'
    ) {
      const owner = String(request.body.code).replace('code-', '');
      return tokens(`access-${owner}`, `refresh-${owner}`, {
        expires_in: owner === 'owner-b' ? 30 : 3600,
      });
    }
    if (request.url === TOKEN_URL) {
      refreshes++;
      if (request.body?.refresh_token !== validRefreshToken) {
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      validRefreshToken = 'refresh-owner-b-2';
      refreshing.resolve();
      await release.promise;
      return tokens('access-owner-b-2', 'refresh-owner-b-2');
    }
    if (request.url === MESSAGES_URL) return message('hi');
    return unexpected();
  });

  await signIn(accounts, 'owner-a');
  await signIn(accounts, 'owner-b');
  const asking = ask(accounts, 'owner-b');
  await refreshing.promise;
  await accounts.disconnect('owner-a');
  release.resolve();
  const result = await asking;

  assert.equal(result.text, 'hi');
  assert.equal(refreshes, 1);
  assert.equal((await accounts.state('owner-b')).status, 'connected');
});

test('a sign-in abandoned during the code exchange cannot report over a new sign-in', async () => {
  await using db = await testPostgres.database();
  const changes: ClaudeConnectionState[] = [];
  const accounts = createClaudeAccounts({
    clock: createClock(),
    store: await openAccountStore({ pool: db.pool() }),
    onChange: (_owner, state) => void changes.push(state),
  });
  const exchanging: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  await using _wire = interceptWire(async (request) => {
    if (request.url !== TOKEN_URL) return unexpected();
    exchanging.resolve();
    await release.promise;
    return Response.json({ error: 'invalid_grant' }, { status: 400 });
  });

  const abandoned = signIn(accounts, 'owner-a');
  await exchanging.promise;
  await accounts.disconnect('owner-a');
  const restarted = await accounts.connect('owner-a');
  release.resolve();
  await abandoned;

  assert.strictEqual(restarted.status, 'pending');
  assert.deepStrictEqual(await accounts.state('owner-a'), restarted);
  assert.deepStrictEqual(
    changes.filter((change) => change.status !== 'unauthenticated'),
    [changes[0], restarted],
  );
});

test('an abandoned sign-in expires after ten minutes', async () => {
  await using db = await testPostgres.database();
  const clock = createClock();
  const accounts = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock,
  });
  await using requests = interceptWire(unexpected);

  const pending = await accounts.connect('owner-a');
  assert.strictEqual(pending.status, 'pending');
  await clock.tickAsync(10 * 60 * 1000 + 1);
  const expired = await accounts.complete(
    'owner-a',
    `pasted-code#${signInState(pending.authorizationUrl)}`,
  );

  assert.equal(expired.status, 'error');
  assert.deepStrictEqual(await accounts.state('owner-a'), {
    status: 'unauthenticated',
  });
  assert.equal(requests.length, 0);
});

test('a token refreshes when the clock reaches its expiry margin, and the new token lasts from that time', async () => {
  await using db = await testPostgres.database();
  const clock = createClock();
  const accounts = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock,
  });
  let issued = 0;
  await using requests = interceptWire((request) => {
    if (request.url === TOKEN_URL) {
      issued++;
      return tokens(`access-${issued}`, `refresh-${issued}`);
    }
    if (request.url === MESSAGES_URL) return message('hi');
    return unexpected();
  });
  const untilMargin = 3600 * 1000 - 60_000;

  await signIn(accounts, 'owner-a');
  await ask(accounts, 'owner-a');
  await clock.tickAsync(untilMargin - 1);
  await ask(accounts, 'owner-a');
  await clock.tickAsync(1);
  await ask(accounts, 'owner-a');
  await clock.tickAsync(untilMargin - 1);
  await ask(accounts, 'owner-a');
  await clock.tickAsync(1);
  await ask(accounts, 'owner-a');

  assert.deepStrictEqual(
    requests
      .filter((request) => request.url === MESSAGES_URL)
      .map((request) => request.authorization),
    [
      'Bearer access-1',
      'Bearer access-1',
      'Bearer access-2',
      'Bearer access-2',
      'Bearer access-3',
    ],
  );
});

test('a store keeps the accounts and the pending sign-ins of a database whose rows still have a fence', async () => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const fenced = new PostgresDeclaration(
    [
      'CREATE SCHEMA "public"',
      `CREATE TABLE "public".provider_accounts (
  provider TEXT NOT NULL,
  owner TEXT NOT NULL,
  tokens JSONB,
  fence BIGINT NOT NULL,
  PRIMARY KEY (provider, owner)
)`,
      `CREATE TABLE "public".provider_account_sign_ins (
  provider TEXT NOT NULL,
  owner TEXT NOT NULL,
  state TEXT NOT NULL,
  pending JSONB NOT NULL,
  fence BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (provider, owner)
)`,
    ],
    { name: '@deepagents/agent/account-store', ledgerSchema: 'public' },
  );
  await fenced.apply(new NodePostgresQueryable(pool), { rows: 'keep' });
  const stored = {
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    expiresAt: 3_600_000,
    user: { email: 'ada@example.com' },
  };
  await pool.query(
    `INSERT INTO provider_accounts (provider, owner, tokens, fence)
     VALUES ('claude', 'owner-a', $1, 7)`,
    [stored],
  );
  const authorizationUrl = 'https://claude.ai/oauth/authorize?state=state-b';
  await pool.query(
    `INSERT INTO provider_account_sign_ins (provider, owner, state, pending, fence, expires_at)
     VALUES ('claude', 'owner-b', 'state-b', $1, 8, 600000)`,
    [{ authorizationUrl, verifier: 'verifier-b' }],
  );
  await using _wire = interceptWire((request) =>
    request.url === TOKEN_URL ? tokens('access-b', 'refresh-b') : unexpected(),
  );

  const store = await openAccountStore({ pool });
  const accounts = createClaudeAccounts({ store, clock: createClock() });
  const kept = await accounts.state('owner-a');
  const keptRow = await store.account('claude', 'owner-a');
  const disconnected = await accounts.disconnect('owner-a');
  const pending = await accounts.state('owner-b');
  const completed = await accounts.complete('owner-b', 'code-b#state-b');

  assert.deepStrictEqual(kept, { status: 'connected', user: stored.user });
  assert.deepStrictEqual(keptRow, { tokens: stored, version: 0n });
  assert.deepStrictEqual(disconnected, { status: 'unauthenticated' });
  assert.deepStrictEqual(pending, {
    status: 'pending',
    authorizationUrl,
    expiresAt: '1970-01-01T00:10:00.000Z',
  });
  assert.equal(completed.status, 'connected');
});

test('unreadable stored tokens read as a disconnected account', async () => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const store = await openAccountStore({ pool });
  // A blob written by an older or broken writer of the database.
  await pool.query(
    `INSERT INTO provider_accounts (provider, owner, tokens, version)
     VALUES ('claude', 'owner-a', '{"apiKey":"not-a-subscription"}', 1)`,
  );
  const accounts = createClaudeAccounts({ store, clock: createClock() });
  await using _wire = interceptWire(unexpected);

  const state = await accounts.state('owner-a');
  const failure = await ask(accounts, 'owner-a').catch(
    (error: unknown) => error,
  );

  assert.deepStrictEqual(state, { status: 'unauthenticated' });
  assert.ok(failure instanceof ClaudeAuthError);
  assert.equal(failure.code, 'not-connected');
});

test('a store that cannot save ends the sign-in with an error instead of throwing', async () => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const store = await openAccountStore({ pool });
  // The database can refuse a write, for example a full disk or a revoked grant.
  await pool.query(`
    CREATE FUNCTION refuse_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'The database refused the write.'; END $$;
    CREATE TRIGGER refuse_write BEFORE INSERT OR UPDATE ON provider_accounts
    FOR EACH ROW EXECUTE FUNCTION refuse_write();
  `);
  const accounts = createClaudeAccounts({ store, clock: createClock() });
  await using _wire = interceptWire((request) => {
    if (request.url === TOKEN_URL) return tokens('access-1', 'refresh-1');
    return unexpected();
  });

  const completed = await signIn(accounts, 'owner-a');

  assert.deepStrictEqual(completed, {
    status: 'error',
    message: 'The database refused the write.',
  });
  assert.deepStrictEqual(await accounts.state('owner-a'), {
    status: 'unauthenticated',
  });
});

test('two hosts refreshing one owner at once spend its refresh token once', async (t) => {
  await using db = await testPostgres.database();
  const pool = db.pool();
  const hostA = createClaudeAccounts({
    store: await openAccountStore({ pool }),
    clock: createClock(),
  });
  const hostB = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  let validRefreshToken = 'refresh-1';
  let refreshes = 0;
  await using requests = interceptWire(async (request) => {
    if (
      request.url === TOKEN_URL &&
      request.body?.grant_type === 'authorization_code'
    ) {
      return tokens('access-1', 'refresh-1', { expires_in: 30 });
    }
    if (request.url === TOKEN_URL) {
      refreshes++;
      // Anthropic rotates refresh tokens: a second use of the old one fails.
      if (request.body?.refresh_token !== validRefreshToken) {
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      validRefreshToken = 'refresh-2';
      // The other host waits for the owner's lock while this one refreshes.
      await lockWaited(pool, t.signal);
      return tokens('access-2', 'refresh-2');
    }
    if (request.url === MESSAGES_URL) return message('hi');
    return unexpected();
  });

  await signIn(hostA, 'owner-a');
  const results = await Promise.all([
    ask(hostA, 'owner-a'),
    ask(hostB, 'owner-a'),
  ]);

  assert.deepStrictEqual(
    {
      texts: results.map((result) => result.text),
      refreshes,
      authorizations: requests
        .filter((request) => request.url === MESSAGES_URL)
        .map((request) => request.authorization),
      states: [
        (await hostA.state('owner-a')).status,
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
});

test('a disconnect on one host wins over a refresh in flight on another', async () => {
  await using db = await testPostgres.database();
  const hostA = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  const storeB = await openAccountStore({ pool: db.pool() });
  const hostB = createClaudeAccounts({ store: storeB, clock: createClock() });
  const refreshing: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  await using _wire = interceptWire(async (request) => {
    if (
      request.url === TOKEN_URL &&
      request.body?.grant_type === 'authorization_code'
    ) {
      return tokens('access-1', 'refresh-1', { expires_in: 30 });
    }
    if (request.url === TOKEN_URL) {
      refreshing.resolve();
      await release.promise;
      return tokens('access-2', 'refresh-2');
    }
    return unexpected();
  });

  await signIn(hostA, 'owner-a');
  const asking = ask(hostA, 'owner-a').catch((error: unknown) => error);
  await refreshing.promise;
  await hostB.disconnect('owner-a');
  const disconnected = await storeB.account('claude', 'owner-a');
  release.resolve();
  const failure = await asking;

  assert.ok(failure instanceof ClaudeAuthError);
  assert.deepStrictEqual(
    {
      code: failure.code,
      hostA: await hostA.state('owner-a'),
      hostB: await hostB.state('owner-a'),
    },
    {
      code: 'not-connected',
      hostA: { status: 'unauthenticated' },
      hostB: { status: 'unauthenticated' },
    },
  );
  assert.deepStrictEqual(
    await storeB.account('claude', 'owner-a'),
    disconnected,
  );
});

test('a sign-in started on one host completes on another', async () => {
  await using db = await testPostgres.database();
  const hostA = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  const hostB = createClaudeAccounts({
    store: await openAccountStore({ pool: db.pool() }),
    clock: createClock(),
  });
  await using requests = interceptWire((request) => {
    if (request.url === TOKEN_URL) return tokens('access-1', 'refresh-1');
    if (request.url === MESSAGES_URL) return message('hi');
    return unexpected();
  });

  const pending = await hostA.connect('owner-a');
  assert.strictEqual(pending.status, 'pending');
  const seenOnB = await hostB.state('owner-a');
  const connected = await hostB.complete(
    'owner-a',
    `pasted-code#${signInState(pending.authorizationUrl)}`,
  );
  await ask(hostA, 'owner-a');

  assert.deepStrictEqual(
    {
      seenOnB,
      connected,
      verifierMatches:
        hash(
          'sha256',
          z
            .string()
            .parse(
              requests.find((request) => request.url === TOKEN_URL)?.body
                ?.code_verifier,
            ),
          'base64url',
        ) ===
        new URL(pending.authorizationUrl).searchParams.get('code_challenge'),
      authorization: requests.find((request) => request.url === MESSAGES_URL)
        ?.authorization,
    },
    {
      seenOnB: pending,
      connected: { status: 'connected', user: { email: 'ada@example.com' } },
      verifierMatches: true,
      authorization: 'Bearer access-1',
    },
  );
});
