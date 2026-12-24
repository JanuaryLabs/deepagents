import { test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';
import assert from 'node:assert/strict';
import pg from 'pg';

import { buildEveApp, worldDatabase } from '@deepagents/eve-testing';
import {
  WorldBootError,
  type WorldBootRefusal,
  connectionBudget,
} from '@deepagents/eve/world';

import {
  facts,
  fixture,
  poolMax,
  send,
  settled,
  worldEnv,
} from '../src/testing/eve-app.fixture.ts';

const build = { env: process.env, skipSandboxPrewarm: true };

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
  await using built = await buildEveApp(fixture(), {
    ...build,
    signal: t.signal,
  });
  const env = worldEnv(database.connectionString, {});
  await using a = await built.serve(env, t.signal);
  await using b = await built.serve(env, t.signal);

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
  await using built = await buildEveApp(fixture(), {
    ...build,
    signal: t.signal,
  });
  const env = worldEnv(database.connectionString, {});
  await using a = await built.serve(env, t.signal);
  await using b = await built.serve(env, t.signal);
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
      await using built = await buildEveApp(fixture(), {
        ...build,
        signal: t.signal,
      });

      const run = await built
        .command(0, worldEnv(database.connectionString, overrides))
        .run({ signal: t.signal });

      assert.notEqual(run.exitCode, 0, run.output);
      assert.ok(run.output.includes(`WorldBootError: ${expected}`), run.output);
    }),
);

test('eve refuses to boot when Postgres has fewer free connections than the budget', async (t) => {
  await using database = await worldDatabase(t.signal);
  await using built = await buildEveApp(fixture(), {
    ...build,
    signal: t.signal,
  });
  await using probe = disposablePool(database.connectionString, 1);
  const {
    rows: [{ max }],
  } = await probe.query<{ max: number }>(
    `SELECT current_setting('max_connections')::int AS max`,
  );

  const run = await built
    .command(
      0,
      worldEnv(database.connectionString, {
        TEST_WORLD_POOL_MAX: String(max),
      }),
    )
    .run({ signal: t.signal });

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
  await using built = await buildEveApp(fixture(), {
    ...build,
    signal: t.signal,
  });

  const run = await built
    .command(
      0,
      worldEnv(database.connectionString, { TEST_WORLD_DECLARED_SPEC: '11' }),
    )
    .run({ signal: t.signal });

  assert.notEqual(run.exitCode, 0, run.output);
  assert.match(
    run.output,
    /supports Worlds with spec version 6 through 10, but the configured World declares spec version 11/,
  );
});
