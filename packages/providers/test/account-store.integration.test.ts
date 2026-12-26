import { createClock } from '@sinonjs/fake-timers';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { test } from '@zukhruf/parameterized-test';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert/strict';

import { AccountStore } from '@deepagents/providers/claude';

const testPostgres = new Postgres({ environment: process.env });

test('a sign-in on an empty database makes the schema and the tables, and another host reads it', async () => {
  await using db = await testPostgres.database();
  const host = () =>
    new AccountStore(
      new PostgresDatabase(new NodePostgresQueryable(db.pool()), {
        schema: 'accounts',
      }),
      { clock: globalThis },
    );
  const signIn = {
    state: 'state-1',
    pending: { userCode: 'ABCD-1234' },
    version: 0n,
    expiresAt: 600_000,
  };

  await host().beginSignIn('codex', 'owner-a', signIn);
  const stored = await host().signIn('codex', 'owner-a');

  assert.deepStrictEqual(stored, signIn);
});

test('a store over a database that may not migrate refuses an empty one, and works once a deploy step has provisioned it', async () => {
  await using db = await testPostgres.database();
  const queryable = new NodePostgresQueryable(db.pool());
  const store = new AccountStore(
    new PostgresDatabase(queryable, { schema: 'public', migrate: false }),
    { clock: globalThis },
  );

  await assert.rejects(store.account('claude', 'owner-a'), SchemaDriftError);
  await new AccountStore(
    new PostgresDatabase(queryable, { schema: 'public' }),
    { clock: globalThis },
  ).provision();
  const account = await store.account('claude', 'owner-a');

  assert.deepStrictEqual(account, { tokens: null, version: 0n });
});

test("the owner's lock beats on the clock that the host gave", async () => {
  await using db = await testPostgres.database();
  const clock = createClock();
  const store = new AccountStore(
    new PostgresDatabase(new NodePostgresQueryable(db.pool()), {
      schema: 'public',
    }),
    { clock },
  );

  const held = await store.exclusive('claude', 'owner-a', async () =>
    clock.countTimers(),
  );

  assert.deepStrictEqual([held, clock.countTimers()], [1, 0]);
});
