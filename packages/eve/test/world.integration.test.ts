import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command, ExitError } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cp, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import pg from 'pg';

import {
  WorldBootError,
  type WorldBootRefusal,
  connectionBudget,
} from '@deepagents/eve/world';

const postgres = new Postgres({ environment: process.env });
const repoModules = resolve(import.meta.dirname, '../../../node_modules');
const eveBin = join(repoModules, 'eve/bin/eve.js');
const bootstrapBin = join(repoModules, '@workflow/world-postgres/bin/setup.js');
const password = 'world-test';
const auth = `Basic ${Buffer.from(`test:${password}`).toString('base64')}`;
const poolMax = 6;

function node(args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
  return new Command(process.execPath, args, { env, clock: globalThis, cwd });
}

async function succeed(name: string, command: Command, signal: AbortSignal) {
  const run = await command.run({ signal });
  if (run.exitCode !== 0) throw new ExitError(name, run);
}

/** A database with world-postgres's schema, as its `bootstrap` CLI makes it. */
async function worldDatabase(signal: AbortSignal) {
  const database = await postgres.database({ signal });
  await succeed(
    'bootstrap',
    node([bootstrapBin], {
      ...process.env,
      WORKFLOW_POSTGRES_URL: database.connectionString,
    }),
    signal,
  );
  return database;
}

/** The fixture app built by `eve build`, in a temporary directory so `.eve/` stays out of the repo. */
async function builtApp(signal: AbortSignal) {
  const directory = await new TemporaryFiles().directory('eve-world-');
  await cp(join(import.meta.dirname, 'fixture'), directory.path, {
    recursive: true,
  });
  await symlink(repoModules, join(directory.path, 'node_modules'));
  await succeed(
    'eve build',
    node(
      [eveBin, 'build', '--skip-sandbox-prewarm'],
      process.env,
      directory.path,
    ),
    signal,
  );
  return directory;
}

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  assert.ok(address !== null && typeof address === 'object');
  return address.port;
}

function worldEnv(
  connectionString: string,
  overrides: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    TEST_WORLD_URL: connectionString,
    TEST_WORLD_POOL_MAX: String(poolMax),
    TEST_WORLD_QUEUE_CONCURRENCY: String(poolMax - 2),
    TEST_WORLD_DEPLOYMENT_ID: 'eve-world-test-1',
    TEST_EVE_PASSWORD: password,
    ...overrides,
  };
}

function eveStart(app: string, port: number, env: NodeJS.ProcessEnv) {
  return node(
    [eveBin, 'start', '--host', '127.0.0.1', '--port', String(port)],
    { ...env, PORT: String(port) },
    app,
  );
}

/** One `eve start` process, ready once it listens; disposal stops its process group. */
async function startedEve(
  app: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
) {
  const port = await freePort();
  const started = await eveStart(app, port, env).start({
    ready: { line: /Listening on/ },
    signal,
  });
  return Object.assign(started, { origin: `http://127.0.0.1:${port}`, port });
}

async function send(origin: string, path: string, message: string) {
  const response = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ message }),
  });
  assert.equal(response.status, 202, await response.clone().text());
  const body: unknown = await response.json();
  assert.ok(
    typeof body === 'object' &&
      body !== null &&
      'sessionId' in body &&
      typeof body.sessionId === 'string',
  );
  return { sessionId: body.sessionId };
}

interface Fact {
  readonly type: string;
  readonly data: Record<string, unknown>;
}

/** The facts of a session's stream, in order: each line holds `{ at, facts }` or a progress record. */
async function facts(origin: string, sessionId: string): Promise<Fact[]> {
  const response = await fetch(
    `${origin}/eve/v1/session/${sessionId}/stream?startIndex=0&follow=false`,
    { headers: { authorization: auth } },
  );
  assert.equal(response.status, 200);
  return (await response.text())
    .split('\n')
    .filter((line) => line.trim() !== '')
    .flatMap((line) => {
      const parsed: { facts?: Fact[] } = JSON.parse(line);
      return parsed.facts ?? [];
    });
}

const settled = (all: Fact[]) =>
  all.filter((fact) => fact.type === 'turn.settled');

function disposablePool(connectionString: string, max: number) {
  const pool = new pg.Pool({ connectionString, max });
  return Object.assign(pool, {
    async [Symbol.asyncDispose]() {
      await pool.end();
    },
  });
}

test('one session takes turns through two eve processes on the host pool world', async (t) => {
  await using database = await worldDatabase(t.signal);
  await using app = await builtApp(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using a = await startedEve(app.path, env, t.signal);
  await using b = await startedEve(app.path, env, t.signal);

  const { sessionId } = await send(a.origin, '/eve/v1/session', 'from a');
  await waitFor(
    async () =>
      assert.equal(settled(await facts(b.origin, sessionId)).length, 1),
    { signal: t.signal },
  );
  const second = await send(b.origin, `/eve/v1/session/${sessionId}`, 'from b');
  assert.equal(second.sessionId, sessionId);
  const all = await waitFor(
    async () => {
      const read = await facts(a.origin, sessionId);
      assert.equal(settled(read).length, 2);
      return read;
    },
    { signal: t.signal },
  );

  assert.deepEqual(
    settled(all).map((fact) => fact.data.outcome),
    ['completed', 'completed'],
  );
  const replies = all
    .filter((fact) => fact.type === 'content.completed')
    .map((fact) => fact.data.value);
  t.diagnostic(`replies: ${JSON.stringify(replies)}`);
  assert.equal(replies.length, 2);
});

test('each eve process holds its pool max plus 2 connections at full load', async (t) => {
  await using database = await worldDatabase(t.signal);
  await using app = await builtApp(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using a = await startedEve(app.path, env, t.signal);
  await using b = await startedEve(app.path, env, t.signal);
  await using sampler = disposablePool(database.connectionString, 1);

  const sessions = await Promise.all(
    Array.from({ length: 16 }, (_, index) =>
      send(
        index % 2 === 0 ? a.origin : b.origin,
        '/eve/v1/session',
        `load ${index}`,
      ),
    ),
  );
  const peak = new Map<string, number>();
  await waitFor(
    async () => {
      const { rows } = await sampler.query<{ name: string; count: number }>(
        `SELECT application_name AS name, count(*)::int AS count
           FROM pg_stat_activity
          WHERE datname = $1 AND application_name LIKE 'eve-world-%'
          GROUP BY application_name`,
        [database.database],
      );
      for (const { name, count } of rows) {
        peak.set(name, Math.max(peak.get(name) ?? 0, count));
      }
      for (const { sessionId } of sessions) {
        assert.equal(settled(await facts(a.origin, sessionId)).length, 1);
      }
    },
    { signal: t.signal },
  );

  t.diagnostic(`peak connections per process: ${JSON.stringify([...peak])}`);
  await using worldPool = disposablePool(database.connectionString, poolMax);
  assert.deepEqual(
    [peak.get(`eve-world-${a.port}`), peak.get(`eve-world-${b.port}`)],
    [connectionBudget(worldPool), connectionBudget(worldPool)],
  );
});

const refused = (detail: WorldBootRefusal) =>
  new WorldBootError(detail).message;

const settingRefusals = [
  'WORKFLOW_POSTGRES_DATA_RETENTION_DAYS',
  'WORKFLOW_POSTGRES_METADATA_RETENTION_DAYS',
  'WORKFLOW_POSTGRES_INVOKE',
  'WORKFLOW_POSTGRES_SKIP_WORKERS',
].map((name) => ({
  name: `${name} set`,
  overrides: { [name]: '1' },
  expected: refused({ reason: 'setting', name }),
}));

void test.each(
  [
    {
      name: 'the deployment id latest',
      overrides: { TEST_WORLD_DEPLOYMENT_ID: 'latest' },
      expected: refused({ reason: 'deployment-id', deploymentId: 'latest' }),
    },
    {
      name: 'an empty deployment id',
      overrides: { TEST_WORLD_DEPLOYMENT_ID: '' },
      expected: refused({ reason: 'deployment-id', deploymentId: '' }),
    },
    {
      name: 'a pool smaller than the queue concurrency plus 2',
      overrides: { TEST_WORLD_QUEUE_CONCURRENCY: String(poolMax - 1) },
      expected: refused({
        reason: 'pool',
        max: poolMax,
        queueConcurrency: poolMax - 1,
      }),
    },
    ...settingRefusals,
  ],
  ({ name, overrides, expected }) =>
    test(`eve refuses to boot on ${name}`, async (t) => {
      await using database = await worldDatabase(t.signal);
      await using app = await builtApp(t.signal);

      const run = await eveStart(
        app.path,
        await freePort(),
        worldEnv(database.connectionString, overrides),
      ).run({ signal: t.signal });

      assert.notEqual(run.exitCode, 0, run.output);
      assert.ok(run.output.includes(`WorldBootError: ${expected}`), run.output);
    }),
);

test('eve refuses to boot when Postgres has fewer free connections than the budget', async (t) => {
  await using database = await worldDatabase(t.signal);
  await using app = await builtApp(t.signal);
  await using probe = disposablePool(database.connectionString, 1);
  const {
    rows: [{ max }],
  } = await probe.query<{ max: number }>(
    `SELECT current_setting('max_connections')::int AS max`,
  );

  const run = await eveStart(
    app.path,
    await freePort(),
    worldEnv(database.connectionString, {
      TEST_WORLD_POOL_MAX: String(max),
    }),
  ).run({ signal: t.signal });

  assert.notEqual(run.exitCode, 0, run.output);
  assert.match(
    run.output,
    new RegExp(
      `WorldBootError: Postgres has \\d+ free connections; this process needs ${max + 2}\\.`,
    ),
    run.output,
  );
});

test('eve refuses to boot on a world that declares a spec its runtime does not run', async (t) => {
  await using database = await worldDatabase(t.signal);
  await using app = await builtApp(t.signal);

  const run = await eveStart(
    app.path,
    await freePort(),
    worldEnv(database.connectionString, { TEST_WORLD_DECLARED_SPEC: '11' }),
  ).run({ signal: t.signal });

  assert.notEqual(run.exitCode, 0, run.output);
  assert.match(
    run.output,
    /supports Worlds with spec version 6 through 10, but the configured World declares spec version 11/,
  );
});
