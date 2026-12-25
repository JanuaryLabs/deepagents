import { PGlite } from '@electric-sql/pglite';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { PgBoss, fromPglite } from 'pg-boss';

import { PglitePgBoss } from './pg-boss-pglite.fixture.ts';

const pgBoss = new PglitePgBoss();

/** The queues, the queue of each job, and the bosses that `pglite` holds, by name. */
async function contents(pglite: PGlite) {
  const queues = await pglite.query('SELECT name FROM pgboss.queue');
  const jobs = await pglite.query('SELECT name FROM pgboss.job');
  const bosses = await pglite.query('SELECT name FROM pgboss.instance');
  return { queues: queues.rows, jobs: jobs.rows, bosses: bosses.rows };
}

/** The time that pg-boss's SQL reads in `pglite`. */
async function jobNow(pglite: PGlite) {
  const { rows } = await pglite.query('SELECT pgboss.job_now() AS now');
  return rows;
}

test('a queue and a job of one database are in neither its neighbour nor a later copy', async () => {
  await using one = await pgBoss.database();
  await using neighbour = await pgBoss.database();
  const boss = await one.boss({ schedule: false, instanceName: 'one' });
  await neighbour.boss({ schedule: false, instanceName: 'neighbour' });
  await boss.createQueue('only-in-one');
  await boss.send('only-in-one', {});
  await using later = await pgBoss.database();
  await later.boss({ schedule: false, instanceName: 'later' });

  assert.deepStrictEqual(await contents(one.pglite), {
    queues: [{ name: 'only-in-one' }],
    jobs: [{ name: 'only-in-one' }],
    bosses: [{ name: 'one' }],
  });
  assert.deepStrictEqual(await contents(neighbour.pglite), {
    queues: [],
    jobs: [],
    bosses: [{ name: 'neighbour' }],
  });
  assert.deepStrictEqual(await contents(later.pglite), {
    queues: [],
    jobs: [],
    bosses: [{ name: 'later' }],
  });
});

test('a copy holds the schema that the installed pg-boss gives a fresh PGlite', async () => {
  await using resources = new AsyncDisposableStack();
  const pglite = resources.use(new PGlite());
  const migrating = resources.adopt(
    new PgBoss({ db: fromPglite(pglite), backend: 'pglite', schedule: false }),
    (boss) => boss.stop({ graceful: false }),
  );
  await migrating.start();
  const database = resources.use(await pgBoss.database());
  const boss = await database.boss({ schedule: false });

  assert.equal(await boss.schemaVersion(), await migrating.schemaVersion());
  const drift = await boss.detectSchemaDrift();
  assert.deepStrictEqual(drift, await migrating.detectSchemaDrift());
  assert.equal(drift.ok, true);
});

test('a clocked database keeps its time while another one ends', async () => {
  const startsAt = new Date(Date.UTC(2100, 0, 1));
  await using database = await pgBoss.clocked(startsAt);
  await database.boss({ schedule: false });
  {
    await using ending = await pgBoss.clocked(startsAt);
    await ending.boss({ schedule: false });
  }

  assert.deepStrictEqual(await jobNow(database.pglite), [{ now: startsAt }]);
});

test('two bosses of a clocked database read its clock, also after one has stopped', async () => {
  await using database = await pgBoss.clocked(Date.UTC(2100, 0, 1));
  const first = await database.boss({ schedule: false });
  await database.boss({ schedule: false });
  await first.stop({ graceful: false });
  const later = new Date(Date.UTC(2100, 0, 2));
  await database.passTo(later);

  assert.deepStrictEqual(await jobNow(database.pglite), [{ now: later }]);
});

test('disposal rejects with the error that a boss reported, and closes the PGlite', async (t) => {
  await using database = await pgBoss.clocked(Date.UTC(2100, 0, 1));
  const boss = await database.boss({ schedule: false });
  await boss.createQueue('broken');
  await database.pglite.exec('ALTER TABLE pgboss.job_common RENAME TO gone');
  const reported = once(boss, 'error', { signal: t.signal });
  // One poll, so one error: the clock stands still, and a poll slower than the
  // interval in real time, which pg-boss follows with another at once, would
  // have to take a minute.
  await boss.work('broken', { pollingIntervalSeconds: 60 }, async () => {});
  const errors = await reported;

  await assert.rejects(database[Symbol.asyncDispose](), {
    name: 'AggregateError',
    message:
      'pg-boss reported an error that the test did not take from database.errors',
    errors,
  });
  assert.equal(database.pglite.closed, true);
});

test('disposal resolves after the test stopped its boss, and a second time', async () => {
  await using database = await pgBoss.database();
  const boss = await database.boss({ schedule: false });
  await boss.stop({ graceful: false });
  await database[Symbol.asyncDispose]();
  await database[Symbol.asyncDispose]();

  assert.equal(database.pglite.closed, true);
});
