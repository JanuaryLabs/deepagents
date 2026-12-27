import { PGlite } from '@electric-sql/pglite';
import { untilAborted } from '@zukhruf/async';
import { suite, test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert/strict';
import { type FindJobsOptions, PgBoss, type Queue, fromPglite } from 'pg-boss';

import {
  PgBossTurnQueue,
  TurnQueueNotInitializedError,
  type TurnRef,
} from '@deepagents/agent';

const testPostgres = new Postgres({ environment: process.env });

const conversation = { chatId: 'child', userId: 'user-1' };

function mailboxTurn(): TurnRef {
  return {
    kind: 'mailbox',
    streamId: `turn/child:${crypto.randomUUID()}`,
    ...conversation,
  };
}

const unobserved = {
  onOrphaned: async () => {},
  onSettled: async () => {},
};

/** A PgBoss that has not started, on an empty database; the disposal stops it. */
interface QueueHost extends AsyncDisposable {
  readonly boss: PgBoss;
}

async function postgresHost(): Promise<QueueHost> {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  const boss = new PgBoss({ connectionString: database.connectionString });
  boss.on('error', () => {});
  resources.defer(() => boss.stop({ graceful: false }));
  const owned = resources.move();
  return { boss, [Symbol.asyncDispose]: () => owned.disposeAsync() };
}

async function pgliteHost(): Promise<QueueHost> {
  await using resources = new AsyncDisposableStack();
  const pglite = resources.use(new PGlite());
  const boss = new PgBoss({ db: fromPglite(pglite), backend: 'pglite' });
  boss.on('error', () => {});
  resources.defer(() => boss.stop({ graceful: false }));
  const owned = resources.move();
  return { boss, [Symbol.asyncDispose]: () => owned.disposeAsync() };
}

void suite.each(
  [
    {
      name: 'postgres',
      makeHost: postgresHost,
      options: { pollingIntervalSeconds: 0.5 },
      notStarted: /Database not opened/,
    },
    {
      name: 'pglite',
      makeHost: pgliteHost,
      options: { pollingIntervalSeconds: 0.5, schema: 'pgboss' },
      notStarted: /relation "pgboss\.queue" does not exist/,
    },
  ],
  (engine) =>
    suite(`the start of PgBossTurnQueue (${engine.name})`, () => {
      test('a queue that nobody initialized opens at its first push and delivers the turn', async (t) => {
        await using host = await engine.makeHost();
        await host.boss.start();
        const queue = new PgBossTurnQueue(host.boss, engine.options);
        const turn = mailboxTurn();

        await queue.push(turn);
        const seen: TurnRef[] = [];
        await using _worker = await queue.consume(async (delivered) => {
          seen.push(delivered);
        }, unobserved);
        await waitFor(() => assert.equal(seen.length, 1), {
          signal: t.signal,
          interval: 25,
        });

        assert.deepStrictEqual(seen, [turn]);
      });

      void test.each<{
        verb: string;
        first: (queue: PgBossTurnQueue) => Promise<unknown>;
        result: unknown;
      }>(
        [
          {
            verb: 'consume',
            first: async (queue) => {
              const seen: TurnRef[] = [];
              const worker = await queue.consume(async (delivered) => {
                seen.push(delivered);
              }, unobserved);
              await worker[Symbol.asyncDispose]();
              return seen;
            },
            result: [],
          },
          {
            verb: 'getTurnActivity',
            first: (queue) => queue.getTurnActivity(conversation),
            result: 'idle',
          },
          {
            verb: 'getCurrentTurn',
            first: (queue) => queue.getCurrentTurn(conversation),
            result: undefined,
          },
          {
            verb: 'isLost',
            first: (queue) => queue.isLost('turn/child#1', 0),
            result: true,
          },
          {
            verb: 'pushAs',
            first: async (queue) => {
              await queue.pushAs(crypto.randomUUID(), mailboxTurn());
              return queue.getTurnActivity(conversation);
            },
            result: 'queued',
          },
        ],
        ({ verb, first, result }) =>
          test(`a queue that nobody initialized opens at its first ${verb}`, async () => {
            await using host = await engine.makeHost();
            await host.boss.start();
            const queue = new PgBossTurnQueue(host.boss, engine.options);

            const queues = [queue.queue, queue.deadLetterQueue];

            const returned = await first(queue);

            assert.deepStrictEqual(
              {
                returned,
                queues: (await host.boss.getQueues(queues))
                  .map(({ name }) => name)
                  .toSorted(),
              },
              { returned: result, queues },
            );
          }),
      );

      test('bind throws until initialize has resolved, and then gives a view that pushes', async (t) => {
        await using host = await engine.makeHost();
        await host.boss.start();
        const queue = new PgBossTurnQueue(host.boss, {
          ...engine.options,
          queue: 'turns',
        });
        const bind = () => queue.bind(host.boss.getDb());
        const refusal = {
          name: 'TurnQueueNotInitializedError',
          queue: 'turns',
          message:
            'PgBossTurnQueue: bind was called before initialize resolved for the queue "turns"; await queue.initialize() before the transaction starts',
        };

        const createQueue = host.boss.createQueue.bind(host.boss);
        const creates = t.mock.method(
          host.boss,
          'createQueue',
          (name: string, options?: Omit<Queue, 'name'>) => {
            assert.throws(bind, refusal, 'the start still runs');
            return createQueue(name, options);
          },
        );

        assert.throws(bind, refusal);
        await queue.initialize();
        assert.equal(creates.mock.callCount(), 2);
        await bind().push(mailboxTurn());

        assert.equal(await queue.getTurnActivity(conversation), 'queued');
      });

      test('two initialize calls at once make the queues once, and a later one reads nothing', async (t) => {
        await using host = await engine.makeHost();
        await host.boss.start();
        const creates = t.mock.method(host.boss, 'createQueue');
        const reads = t.mock.method(host.boss, 'getQueue');
        const queue = new PgBossTurnQueue(host.boss, engine.options);

        await Promise.all([queue.initialize(), queue.initialize()]);
        const readsAtStart = reads.mock.callCount();
        await queue.initialize();

        assert.deepStrictEqual(
          creates.mock.calls.map((call) => call.arguments[0]),
          [queue.deadLetterQueue, queue.queue],
        );
        assert.equal(reads.mock.callCount(), readsAtStart);
      });

      test('an initialize that failed leaves bind refused, and the next one opens the queue', async () => {
        await using host = await engine.makeHost();
        const queue = new PgBossTurnQueue(host.boss, engine.options);

        await assert.rejects(queue.initialize(), engine.notStarted);
        assert.throws(
          () => queue.bind(host.boss.getDb()),
          TurnQueueNotInitializedError,
        );
        await host.boss.start();
        await queue.initialize();
        await queue.bind(host.boss.getDb()).push(mailboxTurn());

        assert.equal(await queue.getTurnActivity(conversation), 'queued');
      });
    }),
);

test('bind throws while initialize still reads the metadata of a queue that another process made, and pushes after it', async (t) => {
  await using resources = new AsyncDisposableStack();
  const pglite = resources.use(new PGlite());
  const boss = new PgBoss({ db: fromPglite(pglite), backend: 'pglite' });
  boss.on('error', () => {});
  await boss.start();
  resources.defer(() => boss.stop({ graceful: false }));
  const peerBoss = new PgBoss({ db: fromPglite(pglite), backend: 'pglite' });
  peerBoss.on('error', () => {});
  await peerBoss.start();
  resources.defer(() => peerBoss.stop({ graceful: false }));
  const options = { schema: 'pgboss' };
  await new PgBossTurnQueue(peerBoss, options).initialize();
  const queue = new PgBossTurnQueue(boss, options);
  const bind = () => queue.bind(boss.getDb());
  const reading: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  const findJobs = boss.findJobs.bind(boss);
  t.mock.method(
    boss,
    'findJobs',
    async (name: string, query?: FindJobsOptions) => {
      if (name === queue.queue) {
        reading.resolve();
        await release.promise;
      }
      return findJobs(name, query);
    },
  );

  const started = queue.initialize();
  try {
    await untilAborted(reading.promise, t.signal);
    assert.throws(bind, TurnQueueNotInitializedError);
  } finally {
    release.resolve();
    await started;
  }
  await bind().push(mailboxTurn());

  assert.equal(await queue.getTurnActivity(conversation), 'queued');
});

test('a worker whose role may not insert into the queue table initializes the queues that a deploy step made, and pushes', async () => {
  await using resources = new AsyncDisposableStack();
  const pglite = resources.use(new PGlite());
  const boss = new PgBoss({ db: fromPglite(pglite), backend: 'pglite' });
  boss.on('error', () => {});
  await boss.start();
  resources.defer(() => boss.stop({ graceful: false }));
  const options = { schema: 'pgboss' };
  await new PgBossTurnQueue(boss, options).initialize();
  await pglite.exec(`
    CREATE ROLE worker;
    GRANT USAGE ON SCHEMA pgboss TO worker;
    GRANT SELECT ON ALL TABLES IN SCHEMA pgboss TO worker;
    GRANT INSERT ON pgboss.job, pgboss.job_common TO worker;
    SET ROLE worker;
  `);

  try {
    const queue = new PgBossTurnQueue(boss, options);
    await queue.initialize();
    await queue.push(mailboxTurn());

    assert.equal(await queue.getTurnActivity(conversation), 'queued');
    await assert.rejects(boss.createQueue(queue.queue), {
      message: 'permission denied for table queue',
    });
  } finally {
    await pglite.exec('RESET ROLE');
  }
});
