import { PGlite } from '@electric-sql/pglite';
import { untilAborted } from '@zukhruf/async';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { PgBoss, fromPglite } from 'pg-boss';

import { PgBossWakeScheduler, type Wake } from '@deepagents/agent';

const testPostgres = new Postgres({ environment: process.env });

test('PgBossWakeScheduler delivers opaque data at or after its due time', async (t) => {
  const database = new PGlite();
  const boss = new PgBoss({
    db: fromPglite(database),
    backend: 'pglite',
    schedule: false,
  });
  boss.on('error', () => {});
  await boss.start();
  const scheduler = new PgBossWakeScheduler<{ value: string }>(boss, {
    queue: 'wake-scheduler-delivery',
    pollingIntervalSeconds: 0.5,
  });
  const otherTree = new PgBossWakeScheduler<{ value: string }>(boss, {
    queue: 'wake-scheduler-other-tree',
    pollingIntervalSeconds: 0.5,
  });
  await scheduler.initialize();
  await otherTree.initialize();

  try {
    const runAt = new Date(Date.now() + 500);
    const wake: Wake<{ value: string }> = {
      id: crypto.randomUUID(),
      runAt,
      data: { value: 'opaque' },
    };
    const delivered = Promise.withResolvers<{
      wake: Wake<{ value: string }>;
      lateMs: number;
    }>();
    const otherTreeDeliveries: Wake<{ value: string }>[] = [];

    await scheduler.schedule(wake);
    await using _otherTreeConsumer = await otherTree.consume(
      async (received) => {
        otherTreeDeliveries.push(received);
      },
    );
    await using _consumer = await scheduler.consume(async (received) => {
      delivered.resolve({
        wake: received,
        lateMs: Date.now() - runAt.getTime(),
      });
    });

    const received = await untilAborted(delivered.promise, t.signal);
    assert.deepEqual(received.wake, wake);
    assert.deepEqual(otherTreeDeliveries, []);
    assert.ok(received.lateMs >= 0, 'future wake is not delivered early');
  } finally {
    await boss.stop({ graceful: false });
    await database.close();
  }
});

async function pgliteHarness() {
  const queue = 'wake-scheduler-contract';
  const database = new PGlite();
  const boss = new PgBoss({
    db: fromPglite(database),
    backend: 'pglite',
    schedule: false,
  });
  boss.on('error', () => {});
  await boss.start();
  const scheduler = new PgBossWakeScheduler<{ value: string }>(boss, {
    queue,
    pollingIntervalSeconds: 0.5,
  });
  await scheduler.initialize();
  return {
    boss,
    database,
    queue,
    scheduler,
    async [Symbol.asyncDispose]() {
      await boss.stop({ graceful: false });
      await database.close();
    },
  };
}

function dueWake(value: string): Wake<{ value: string }> {
  return {
    id: crypto.randomUUID(),
    runAt: new Date(Date.now() - 1_000),
    data: { value },
  };
}

/** A wake due after `ms`: once it is delivered, its consumer has claimed what was due before. */
function laterWake(value: string, ms: number): Wake<{ value: string }> {
  return { ...dueWake(value), runAt: new Date(Date.now() + ms) };
}

async function waitForCount(
  t: TestContext,
  values: unknown[],
  count: number,
  label: string,
) {
  await waitFor(() => assert.equal(values.length, count, label), {
    signal: t.signal,
    interval: 25,
  });
}

test('PgBossWakeScheduler deduplicates equal wakes and rejects conflicting id reuse', async (t) => {
  await using h = await pgliteHarness();
  const wake = dueWake('same');
  await h.scheduler.schedule(wake);
  await h.scheduler.schedule(wake);
  await assert.rejects(
    h.scheduler.schedule({ ...wake, data: { value: 'different' } }),
    /already in use/,
  );

  const seen: Wake<{ value: string }>[] = [];
  await using _consumer = await h.scheduler.consume(async (received) => {
    seen.push(received);
  });
  await waitForCount(t, seen, 1, 'one equal wake is delivered');
  await waitFor(
    async () =>
      assert.equal(
        (await h.boss.findJobs(h.queue, { id: wake.id })).length,
        0,
        'spent receipt is deleted',
      ),
    { signal: t.signal, interval: 25 },
  );
  const later = laterWake('later', 700);
  await h.scheduler.schedule(later);
  await waitFor(() => assert.ok(seen.some(({ id }) => id === later.id)), {
    signal: t.signal,
    interval: 25,
  });
  assert.deepEqual(seen, [wake, later]);
});

test('PgBossWakeScheduler cancels a wake before it is claimed', async (t) => {
  await using h = await pgliteHarness();
  const wake = { ...dueWake('cancelled'), runAt: new Date(Date.now() + 300) };
  await h.scheduler.schedule(wake);
  await h.scheduler.cancel(wake.id);
  const delivered: string[] = [];
  await using _consumer = await h.scheduler.consume(async ({ data }) => {
    delivered.push(data.value);
  });
  await h.scheduler.schedule(laterWake('later', 1_100));
  await waitFor(() => assert.ok(delivered.includes('later')), {
    signal: t.signal,
    interval: 25,
  });
  assert.deepEqual(delivered, ['later']);
  await h.scheduler.cancel(wake.id);
});

test('PgBossWakeScheduler retries a handler failure', async (t) => {
  await using h = await pgliteHarness();
  const attempts: string[] = [];
  const wake = dueWake('retry');
  await h.scheduler.schedule(wake);
  await using _consumer = await h.scheduler.consume(async ({ data }) => {
    attempts.push(data.value);
    if (attempts.length === 1) throw new Error('transient handler failure');
  });
  await waitForCount(t, attempts, 2, 'failed handler is retried');
  assert.deepEqual(attempts, ['retry', 'retry']);
});

test('PgBossWakeScheduler cancellation after claim permits one handler but no redelivery', async (t) => {
  await using h = await pgliteHarness();
  const wake = dueWake('claim-race');
  const started: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  const attempts: string[] = [];
  await h.scheduler.schedule(wake);
  await using _consumer = await h.scheduler.consume(async ({ data }) => {
    attempts.push(data.value);
    started.resolve();
    await release.promise;
  });
  await started.promise;
  await h.scheduler.cancel(wake.id);
  release.resolve();
  await waitForCount(t, attempts, 1, 'claimed handler runs once');
  await h.scheduler.schedule(laterWake('later', 1_100));
  await waitFor(() => assert.ok(attempts.includes('later')), {
    signal: t.signal,
    interval: 25,
  });
  assert.deepEqual(attempts, ['claim-race', 'later']);
});

test('PgBossWakeScheduler disposal stops claims and a replacement consumes the wake', async (t) => {
  await using h = await pgliteHarness();
  const seen: string[] = [];
  const first = await h.scheduler.consume(async ({ data }) => {
    seen.push(data.value);
  });
  await first[Symbol.asyncDispose]();
  await h.scheduler.schedule(dueWake('after-dispose'));
  const witness = new PgBossWakeScheduler<{ value: string }>(h.boss, {
    queue: 'wake-scheduler-witness',
    pollingIntervalSeconds: 0.5,
  });
  await witness.initialize();
  await witness.schedule(laterWake('later', 700));
  const witnessed: PromiseWithResolvers<void> = Promise.withResolvers();
  await using _witness = await witness.consume(async () => {
    witnessed.resolve();
  });
  await untilAborted(witnessed.promise, t.signal);
  assert.equal(seen.length, 0);

  await using _replacement = await h.scheduler.consume(async ({ data }) => {
    seen.push(data.value);
  });
  await waitForCount(t, seen, 1, 'replacement receives backlog');
  assert.deepEqual(seen, ['after-dispose']);
});

test('PgBossWakeScheduler keeps a future wake across a pg-boss restart', async (t) => {
  const queue = 'wake-scheduler-restart';
  const database = new PGlite();
  const firstBoss = new PgBoss({
    db: fromPglite(database),
    backend: 'pglite',
    schedule: false,
  });
  firstBoss.on('error', () => {});
  await firstBoss.start();
  const wake = { ...dueWake('restart'), runAt: new Date(Date.now() + 500) };
  const firstScheduler = new PgBossWakeScheduler<{ value: string }>(firstBoss, {
    queue,
    pollingIntervalSeconds: 0.5,
  });
  await firstScheduler.initialize();
  await firstScheduler.schedule(wake);
  await firstBoss.stop({ graceful: false });

  const secondBoss = new PgBoss({
    db: fromPglite(database),
    backend: 'pglite',
    schedule: false,
  });
  secondBoss.on('error', () => {});
  try {
    await secondBoss.start();
    const secondScheduler = new PgBossWakeScheduler<{ value: string }>(
      secondBoss,
      { queue, pollingIntervalSeconds: 0.5 },
    );
    await secondScheduler.initialize();
    const seen: Wake<{ value: string }>[] = [];
    await using _consumer = await secondScheduler.consume(async (received) => {
      seen.push(received);
    });
    await waitForCount(t, seen, 1, 'restarted scheduler receives wake');
    assert.deepEqual(seen, [wake]);
  } finally {
    await secondBoss.stop({ graceful: false });
    await database.close();
  }
});

test('PgBossWakeScheduler preserves deduplication, retry, cancellation, and restart on PostgreSQL', async (t) => {
  await using container = await testPostgres.database();

  const queue = 'wake-scheduler-contract';
  const firstBoss = new PgBoss({
    connectionString: container.connectionString,
    schedule: false,
  });
  firstBoss.on('error', () => {});
  await firstBoss.start();
  const firstScheduler = new PgBossWakeScheduler<{ value: string }>(firstBoss, {
    queue,
    pollingIntervalSeconds: 0.5,
  });
  await firstScheduler.initialize();

  const retried = dueWake('postgres-retry');
  await firstScheduler.schedule(retried);
  await firstScheduler.schedule(retried);
  const attempts: string[] = [];
  const consumer = await firstScheduler.consume(async ({ data }) => {
    attempts.push(data.value);
    if (attempts.length === 1) throw new Error('retry on postgres');
  });
  await waitForCount(t, attempts, 2, 'postgres retries one deduplicated wake');
  await consumer[Symbol.asyncDispose]();

  const claimed = dueWake('postgres-claim-race');
  const claimedStarted: PromiseWithResolvers<void> = Promise.withResolvers();
  const releaseClaimed: PromiseWithResolvers<void> = Promise.withResolvers();
  const claimedAttempts: string[] = [];
  await firstScheduler.schedule(claimed);
  const claimedConsumer = await firstScheduler.consume(async ({ data }) => {
    claimedAttempts.push(data.value);
    claimedStarted.resolve();
    await releaseClaimed.promise;
  });
  await claimedStarted.promise;
  await firstScheduler.cancel(claimed.id);
  releaseClaimed.resolve();
  await waitForCount(t, claimedAttempts, 1, 'claimed postgres wake runs once');
  await claimedConsumer[Symbol.asyncDispose]();

  const cancelled = {
    ...dueWake('postgres-cancel'),
    runAt: new Date(Date.now() + 300),
  };
  await firstScheduler.schedule(cancelled);
  await firstScheduler.cancel(cancelled.id);

  const restart = {
    ...dueWake('postgres-restart'),
    runAt: new Date(Date.now() + 500),
  };
  await firstScheduler.schedule(restart);
  const afterDispose = dueWake('postgres-after-dispose');
  await firstScheduler.schedule(afterDispose);
  await firstBoss.stop({ graceful: false });

  const secondBoss = new PgBoss({
    connectionString: container.connectionString,
    schedule: false,
  });
  secondBoss.on('error', () => {});
  try {
    await secondBoss.start();
    const secondScheduler = new PgBossWakeScheduler<{ value: string }>(
      secondBoss,
      { queue, pollingIntervalSeconds: 0.5 },
    );
    await secondScheduler.initialize();
    const seen: string[] = [];
    await using _replacement = await secondScheduler.consume(
      async ({ data }) => {
        seen.push(data.value);
      },
    );
    await waitForCount(t, seen, 2, 'replacement receives restart backlog');
    await secondScheduler.schedule(laterWake('postgres-later', 700));
    await waitFor(() => assert.ok(seen.includes('postgres-later')), {
      signal: t.signal,
      interval: 25,
    });
    assert.deepEqual(seen.toSorted(), [
      'postgres-after-dispose',
      'postgres-later',
      'postgres-restart',
    ]);
    await waitFor(
      async () =>
        assert.equal(
          (
            await secondBoss.findJobs(queue, {
              id: afterDispose.id,
            })
          ).length,
          0,
        ),
      { signal: t.signal, interval: 25 },
    );
  } finally {
    await secondBoss.stop({ graceful: false });
  }
});

test('a wake scheduled through a bound scheduler, on a queue that another process made after this PgBoss started, runs on the transaction client alone, so a one-client pool completes', async () => {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  // The transaction holds the one connection: a read of the queue's metadata
  // inside it waits for that connection, and times out.
  const pool = database.pool({ max: 1, connectionTimeoutMillis: 5_000 });
  const boss = new PgBoss({
    db: { executeSql: (text, values) => pool.query(text, values) },
    schedule: false,
  });
  boss.on('error', () => {});
  await boss.start();
  resources.defer(() => boss.stop({ graceful: false }));
  const peerBoss = new PgBoss({
    connectionString: database.connectionString,
    schedule: false,
  });
  peerBoss.on('error', () => {});
  await peerBoss.start();
  resources.defer(() => peerBoss.stop({ graceful: false }));
  const queue = 'wake-scheduler-of-a-peer';
  await new PgBossWakeScheduler<{ value: string }>(peerBoss, {
    queue,
  }).initialize();
  const scheduler = new PgBossWakeScheduler<{ value: string }>(boss, { queue });
  const wake = dueWake('bound');

  await scheduler.initialize();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await scheduler
      .bind({ executeSql: (text, values) => client.query(text, values) })
      .schedule(wake);
    await client.query('COMMIT');
  } finally {
    client.release();
  }

  assert.deepStrictEqual(
    (await peerBoss.findJobs(queue)).map(({ id, data }) => ({ id, data })),
    [{ id: wake.id, data: wake.data }],
  );
});

test('PgBossWakeScheduler retries after a PostgreSQL worker dies mid-handler', async (t) => {
  await using container = await testPostgres.database();

  const queue = 'wake-scheduler-worker-death';
  const bossOptions = {
    connectionString: container.connectionString,
    schedule: false as const,
    monitorIntervalSeconds: 1,
    superviseIntervalSeconds: 1,
    maintenanceIntervalSeconds: 1,
  };
  const firstBoss = new PgBoss(bossOptions);
  firstBoss.on('error', () => {});
  await firstBoss.start();
  const firstScheduler = new PgBossWakeScheduler<{ value: string }>(firstBoss, {
    queue,
    pollingIntervalSeconds: 0.5,
    heartbeatSeconds: 10,
    expireInSeconds: 60,
  });
  await firstScheduler.initialize();
  await firstScheduler.schedule(dueWake('worker-death'));
  const started: PromiseWithResolvers<void> = Promise.withResolvers();
  await firstScheduler.consume(async () => {
    started.resolve();
    await new Promise<never>(() => {});
  });
  await started.promise;
  await firstBoss.stop({ graceful: false });

  const secondBoss = new PgBoss(bossOptions);
  secondBoss.on('error', () => {});
  try {
    await secondBoss.start();
    const secondScheduler = new PgBossWakeScheduler<{ value: string }>(
      secondBoss,
      {
        queue,
        pollingIntervalSeconds: 0.5,
        heartbeatSeconds: 10,
        expireInSeconds: 60,
      },
    );
    await secondScheduler.initialize();
    const seen: string[] = [];
    await using _replacement = await secondScheduler.consume(
      async ({ data }) => {
        seen.push(data.value);
      },
    );
    await waitFor(() => assert.deepEqual(seen, ['worker-death']), {
      signal: t.signal,
      interval: 100,
    });
  } finally {
    await secondBoss.stop({ graceful: false });
  }
});

test('PgBossWakeScheduler consumer disposal waits for a claimed wake before releasing its resources', async () => {
  await using h = await pgliteHarness();
  const entered: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  await h.scheduler.schedule(dueWake('drain'));
  const worker = await h.scheduler.consume(async () => {
    entered.resolve();
    await release.promise;
  });
  let disposing: PromiseLike<void> | undefined;
  try {
    await entered.promise;
    let worked: 'active' | 'disposed' = 'active';
    disposing = worker[Symbol.asyncDispose]().then(() => {
      worked = 'disposed';
    });
    assert.deepEqual(
      (await h.boss.findJobs(h.queue)).map(({ state }) => state),
      ['active'],
    );
    assert.equal(worked, 'active');
    release.resolve();
    await disposing;
    assert.equal((await h.boss.findJobs(h.queue)).length, 0);
  } finally {
    release.resolve();
    await disposing;
    await worker[Symbol.asyncDispose]();
  }
});
