import { untilAborted } from '@zukhruf/async';
import { PostgresDatabase as StorageDatabase } from '@zukhruf/database/postgres';
import { test } from '@zukhruf/parameterized-test';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import type { PostgresQueryable } from '@zukhruf/sql/postgres';
import { waitFor } from '@zukhruf/testing/async';
import {
  Postgres,
  type PostgresDatabase,
  postgresPool,
} from '@zukhruf/testing/postgres';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import type { Pool } from 'pg';
import { PgBoss } from 'pg-boss';

import {
  type AdmissionScope,
  AgentRuntime,
  AgentStorageDatabaseMismatchError,
  PostgresAgentStorage,
  type SandboxIdleWake,
  type Wake,
  defineAgent,
  defineStack,
} from '@deepagents/agent';
import { PollingChangeSource, StreamStore } from '@deepagents/context';
import {
  InterAgentCommunicationTypes,
  createInterAgentCommunication,
} from '@deepagents/team';

import { buildSandbox } from '../testing/build-sandbox.fixture.ts';
import { textResult } from '../testing/stream-results.fixture.ts';
import { userTurn } from '../testing/user-turn.fixture.ts';

const testPostgres = new Postgres({ environment: process.env });

/** The storage's database on `pool`, as a host builds it. */
function storageDatabase(
  pool: Pool,
  options: { migrate?: boolean } = {},
): StorageDatabase {
  return new StorageDatabase(new NodePostgresQueryable(pool), {
    schema: 'public',
    ...options,
  });
}

/** The tables of the storage's schema, its ledger too. */
async function publicTables(pool: Pool): Promise<string[]> {
  const { rows } = await pool.query<{ name: string }>(
    `SELECT tablename AS name FROM pg_tables
      WHERE schemaname = 'public' ORDER BY tablename`,
  );
  return rows.map(({ name }) => name);
}

async function startedBoss(
  resources: AsyncDisposableStack,
  database: PostgresDatabase,
): Promise<PgBoss> {
  const boss = new PgBoss({ connectionString: database.connectionString });
  boss.on('error', () => {});
  await boss.start();
  resources.defer(() => boss.stop({ graceful: false }));
  return boss;
}

/** Writes a child chat, its stream, a trigger-turn mail and its turn through every bound part. */
async function admitChild(scope: AdmissionScope, chatId: string) {
  await scope.store.createChat({ id: chatId, userId: 'user-1' });
  await scope.mailboxStore.enqueue({
    ...createInterAgentCommunication({
      author: { chatId: 'root', userId: 'user-1' },
      recipient: { chatId, userId: 'user-1' },
      content: 'new task',
      type: InterAgentCommunicationTypes.NewTask,
    }),
    triggerTurn: true,
  });
  await scope.queue.push({
    kind: 'mailbox',
    streamId: `turn/${chatId}#1`,
    chatId,
    userId: 'user-1',
  });
  await scope.streams.createStream({
    id: `turn/${chatId}#1`,
    status: 'queued',
    createdAt: Date.UTC(2026, 0, 1),
    startedAt: null,
    finishedAt: null,
    cancelRequestedAt: null,
    error: null,
  });
}

/** What another connection sees of `admitChild`'s four writes. */
async function admitted(storage: PostgresAgentStorage, chatId: string) {
  const conversation = { chatId, userId: 'user-1' };
  return {
    chat: (await storage.store.getChat(chatId))?.userId,
    stream: await storage.streams.store.getStreamStatus(`turn/${chatId}#1`),
    mail: await storage.mailboxStore.hasPendingTriggerTurn(conversation),
    turn: await storage.queue.getTurnActivity(conversation),
  };
}

const NOTHING = {
  chat: undefined,
  stream: undefined,
  mail: false,
  turn: 'idle',
};
const EVERYTHING = {
  chat: 'user-1',
  stream: 'queued',
  mail: true,
  turn: 'queued',
};

function idleWake(chatId: string): Wake<SandboxIdleWake> {
  const runAt = new Date(Date.now() - 1_000);
  return {
    id: crypto.randomUUID(),
    runAt,
    data: {
      conversation: { chatId, userId: 'user-1' },
      turnId: `turn/${chatId}#1`,
      scheduledFor: runAt.getTime(),
    },
  };
}

/** Backends of `pool`'s database, PgBoss's own aside, that wait for an advisory lock. */
async function advisoryWaiters(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ waiting: number }>(
    `SELECT count(*)::int AS waiting
     FROM pg_locks JOIN pg_stat_activity USING (pid)
     WHERE pg_locks.locktype = 'advisory' AND NOT pg_locks.granted
       AND pg_stat_activity.datname = current_database()
       AND pg_stat_activity.application_name <> 'pgboss'`,
  );
  return rows[0]?.waiting ?? 0;
}

void test.each(
  [
    { part: 'boss', named: 'PgBoss' },
    { part: 'pool', named: 'its pool' },
  ],
  ({ part, named }) =>
    test(`initialize refuses a ${part} on another database than the storage's, naming the part and both databases, and makes no table and no queue`, async () => {
      await using resources = new AsyncDisposableStack();
      const server = resources.use(await testPostgres.database());
      const other = resources.use(await testPostgres.database());
      const pool = server.pool();
      const boss = await startedBoss(
        resources,
        part === 'boss' ? other : server,
      );
      await using storage = new PostgresAgentStorage({
        database: storageDatabase(pool),
        pool: part === 'pool' ? other.pool() : pool,
        boss,
      });

      const failure = await storage.initialize().then(
        () => 'started',
        (error: unknown) => error,
      );

      assert.ok(
        failure instanceof AgentStorageDatabaseMismatchError,
        inspect(failure),
      );
      const [database, partDatabase] = await Promise.all(
        [pool, other.pool()].map(async (reached) => {
          const { rows } = await reached.query<{
            database: string;
            systemIdentifier: string;
          }>(
            `SELECT current_database() AS database,
                    (SELECT system_identifier::text FROM pg_control_system()) AS "systemIdentifier"`,
          );
          return rows[0];
        }),
      );
      assert.deepStrictEqual(
        {
          failure: Object.assign({}, failure, { message: failure.message }),
          tables: await publicTables(pool),
          queue: await boss.getQueue('zukhruf-turns'),
        },
        {
          failure: {
            name: 'AgentStorageDatabaseMismatchError',
            database,
            part,
            partDatabase,
            message: `PostgresAgentStorage needs its database and ${named} on one PostgreSQL database; its database is "${database.database}" (system ${database.systemIdentifier}) and ${named} reaches "${partDatabase.database}" (system ${partDatabase.systemIdentifier})`,
          },
          tables: [],
          queue: null,
        },
      );
    }),
);

test('a worker whose role may not insert into the queue table of pg-boss opens the storage and a settle queue that a deploy step made, and admits a turn, a settle intent and an idle wake', async () => {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  const admin = database.pool();
  const deployBoss = await startedBoss(resources, database);
  {
    await using deployed = new PostgresAgentStorage({
      database: storageDatabase(admin),
      pool: admin,
      boss: deployBoss,
    });
    await deployed.initialize();
    await deployed.settleQueue('follow-up');
  }
  const role = `worker_${crypto.randomUUID().replaceAll('-', '_')}`;
  await admin.query(`
    CREATE ROLE "${role}" LOGIN PASSWORD 'worker';
    GRANT USAGE ON SCHEMA public, pgboss TO "${role}";
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON ALL TABLES IN SCHEMA public, pgboss TO "${role}";
    REVOKE INSERT ON pgboss.queue FROM "${role}";
  `);
  resources.defer(async () => {
    await admin.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}";`);
  });
  const url = new URL(database.connectionString);
  url.username = role;
  url.password = 'worker';
  const connectionString = url.toString();
  const { pool } = resources.use(postgresPool({ connectionString }));
  // With its cron on, pg-boss creates a queue of its own at every start.
  const boss = new PgBoss({ connectionString, schedule: false });
  boss.on('error', () => {});
  await boss.start();
  resources.defer(() => boss.stop({ graceful: false }));
  const conversation = { chatId: 'root', userId: 'user-1' };
  const turnId = 'turn/root#1';
  const intentId = crypto.randomUUID();
  const wake = idleWake('root');

  await using storage = new PostgresAgentStorage({
    // The deploy step made the tables: this role may not.
    database: storageDatabase(pool, { migrate: false }),
    pool,
    boss,
  });
  await storage.initialize();
  await storage.settleQueue('follow-up');
  await storage.admit({ userId: 'user-1', treeId: 'root' }, async (scope) => {
    await scope.queue.push({
      kind: 'mailbox',
      streamId: turnId,
      ...conversation,
    });
    await scope.settleIntents.record('follow-up', intentId, {
      conversation,
      turnId,
    });
    await scope.sandboxIdleWakes.schedule(wake);
  });

  const jobIds = async (queue: string) =>
    (await deployBoss.findJobs(queue)).map((job) => job.id);
  assert.deepStrictEqual(
    {
      turn: await storage.queue.getTurnActivity(conversation),
      intents: await jobIds('zukhruf-turns-settle-follow-up'),
      wakes: await jobIds('zukhruf-turns-sandbox-idle'),
    },
    { turn: 'queued', intents: [intentId], wakes: [wake.id] },
  );
  await assert.rejects(boss.createQueue('zukhruf-turns-sandbox-idle'), {
    code: '42501',
    message: 'permission denied for table queue',
  });
});

test('a runtime whose stack only builds the storage, on an empty database with a pool of one connection, runs one turn', async (t) => {
  await using resources = new AsyncDisposableStack();
  const server = resources.use(await testPostgres.database());
  const pool = server.pool({ max: 1 });
  const boss = await startedBoss(resources, server);
  const host = resources.use(
    await new AgentRuntime(
      defineAgent({
        name: 'root',
        model: new MockLanguageModelV4({
          doStream: async () => textResult('done'),
        }),
        sandbox: buildSandbox(),
        instructions: [],
      }),
    ).initialize(
      defineStack(async (stackResources) => ({
        storage: stackResources.use(
          new PostgresAgentStorage({
            database: storageDatabase(pool),
            boss,
            // LISTEN would keep the one connection.
            changeSource: new PollingChangeSource({
              reads: new StreamStore(storageDatabase(pool)),
            }),
            queue: { pollingIntervalSeconds: 0.5 },
          }),
        ),
        clock: globalThis,
      })),
    ),
  );

  resources.use(await host.work());
  const turn = await host.enqueue(
    { chatId: 'first', userId: 'user-1' },
    userTurn('t-1', 'hello'),
  );
  const chunks = await untilAborted(Array.fromAsync(turn.stream), t.signal);

  assert.deepStrictEqual(
    chunks.flatMap((chunk) =>
      chunk.type === 'text-delta' ? [chunk.delta] : [],
    ),
    ['done'],
  );
});

test('two hosts that start at once on an empty database, each with its own pool and PgBoss, both start and both admit', async () => {
  await using resources = new AsyncDisposableStack();
  const server = resources.use(await testPostgres.database());
  const [first, second] = await Promise.all(
    [1, 2].map(async () => {
      const pool = server.pool();
      return resources.use(
        new PostgresAgentStorage({
          database: storageDatabase(pool),
          pool,
          boss: await startedBoss(resources, server),
        }),
      );
    }),
  );

  await Promise.all([first.initialize(), second.initialize()]);
  await Promise.all(
    [first, second].map((storage, host) =>
      storage.admit({ userId: 'user-1', treeId: `tree-${host}` }, (scope) =>
        admitChild(scope, `child-${host}`),
      ),
    ),
  );

  assert.deepStrictEqual(
    [await admitted(first, 'child-1'), await admitted(second, 'child-0')],
    [EVERYTHING, EVERYTHING],
  );
});

test('with migrate: false on an empty database initialize rejects and makes no table and no queue; once another host has made them, the same storage starts', async () => {
  await using resources = new AsyncDisposableStack();
  const server = resources.use(await testPostgres.database());
  const pool = server.pool();
  const boss = await startedBoss(resources, server);
  await using checking = new PostgresAgentStorage({
    database: storageDatabase(pool, { migrate: false }),
    pool,
    boss,
  });

  await assert.rejects(checking.initialize(), { name: 'SchemaDriftError' });
  const refused = {
    tables: await publicTables(pool),
    queues: [
      await boss.getQueue('zukhruf-turns'),
      await boss.getQueue('zukhruf-turns-sandbox-idle'),
    ],
  };
  {
    await using deploying = new PostgresAgentStorage({
      database: storageDatabase(pool),
      pool,
      boss,
    });
    await deploying.initialize();
  }
  await checking.initialize();
  await checking.admit({ userId: 'user-1', treeId: 'root' }, (scope) =>
    admitChild(scope, 'child'),
  );

  assert.deepStrictEqual(
    { refused, admitted: await admitted(checking, 'child') },
    { refused: { tables: [], queues: [null, null] }, admitted: EVERYTHING },
  );
});

test('a pushAs as the first call on a storage that nobody initialized waits for its start', async () => {
  await using resources = new AsyncDisposableStack();
  const server = resources.use(await testPostgres.database());
  const pool = server.pool();
  const boss = await startedBoss(resources, server);
  await using storage = new PostgresAgentStorage({
    database: storageDatabase(pool),
    pool,
    boss,
  });
  const conversation = { chatId: 'child', userId: 'user-1' };

  await storage.queue.pushAs(crypto.randomUUID(), {
    kind: 'mailbox',
    streamId: 'turn/child#1',
    ...conversation,
  });

  // The start makes this queue last, and the turn queue alone never makes it.
  assert.ok(await boss.getQueue('zukhruf-turns-sandbox-idle'));
  assert.equal(await storage.queue.getTurnActivity(conversation), 'queued');
});

test('initialize, admit and settleQueue at once on a storage that nobody initialized share one start, and a later call does nothing', async () => {
  await using resources = new AsyncDisposableStack();
  const server = resources.use(await testPostgres.database());
  const pool = server.pool();
  const boss = await startedBoss(resources, server);
  const statements: string[] = [];
  const queryable = new NodePostgresQueryable(pool);
  const recorded: PostgresQueryable = {
    query: (sql, parameters, options) => {
      statements.push(sql);
      return queryable.query(sql, parameters, options);
    },
    transaction: (work, options) => queryable.transaction(work, options),
  };
  await using storage = new PostgresAgentStorage({
    database: new StorageDatabase(recorded, { schema: 'public' }),
    pool,
    boss,
  });
  const beforeTheStart = [...statements];

  await Promise.all([
    storage.initialize(),
    storage.admit({ userId: 'user-1', treeId: 'root' }, (scope) =>
      admitChild(scope, 'child'),
    ),
    storage.settleQueue('follow-up'),
  ]);
  const afterOne = statements.length;
  await storage.initialize();

  assert.deepStrictEqual(
    {
      beforeTheStart,
      checks: statements.filter((sql) => sql.includes('system_identifier'))
        .length,
      later: statements.length - afterOne,
      admitted: await admitted(storage, 'child'),
    },
    { beforeTheStart: [], checks: 1, later: 0, admitted: EVERYTHING },
  );
});

test('an admission whose work throws leaves none of its chat, stream, mail and turn; one that resolves commits all four', async () => {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  const boss = await startedBoss(resources, database);
  const pool = database.pool();
  await using storage = new PostgresAgentStorage({
    database: storageDatabase(pool),
    pool,
    boss,
  });
  await storage.initialize();
  const tree = { userId: 'user-1', treeId: 'root' };

  const refusal = storage.admit(tree, async (scope) => {
    await admitChild(scope, 'refused');
    throw new Error('admission refused');
  });
  await assert.rejects(refusal, /admission refused/);
  const accepted = await storage.admit(tree, async (scope) => {
    await admitChild(scope, 'accepted');
    return 'accepted';
  });

  assert.deepStrictEqual(
    {
      accepted,
      refused: await admitted(storage, 'refused'),
      admitted: await admitted(storage, 'accepted'),
    },
    { accepted: 'accepted', refused: NOTHING, admitted: EVERYTHING },
  );
});

test('a session terminated in the middle of an admission leaves none of its writes', async (t) => {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  const boss = await startedBoss(resources, database);
  const pool = database.pool();
  await using storage = new PostgresAgentStorage({
    database: storageDatabase(pool),
    pool,
    boss,
  });
  await storage.initialize();
  const observer = database.pool();
  // Platform setup no storage operation exposes: hold the message search
  // table, which only addMessage writes, so the admission stops after all
  // four parts have written.
  const holder = await observer.connect();
  resources.defer(() => holder.release());
  await holder.query('BEGIN');
  await holder.query(
    'LOCK TABLE "public"."messages_fts" IN ACCESS EXCLUSIVE MODE',
  );

  const admission = storage.admit(
    { userId: 'user-1', treeId: 'root' },
    async (scope) => {
      await admitChild(scope, 'child');
      await scope.store.addMessage({
        id: 'child-task',
        chatId: 'child',
        parentId: null,
        name: 'user',
        data: { role: 'user', parts: [{ type: 'text', text: 'new task' }] },
        createdAt: Date.UTC(2026, 0, 1),
      });
    },
  );
  const outcome = admission.then(
    () => 'committed',
    () => 'failed',
  );
  const pid = await waitFor(
    async () => {
      const { rows } = await observer.query<{ pid: number }>(
        `SELECT pid FROM pg_locks
         WHERE relation = '"public"."messages_fts"'::regclass AND NOT granted`,
      );
      assert.equal(rows.length, 1);
      return rows[0]?.pid;
    },
    { signal: t.signal, interval: 25 },
  );
  await observer.query('SELECT pg_terminate_backend($1)', [pid]);
  const settled = await outcome;
  await holder.query('ROLLBACK');

  assert.deepStrictEqual(
    { settled, left: await admitted(storage, 'child') },
    { settled: 'failed', left: NOTHING },
  );
});

test('two storages on separate pools admit one tree in turn: the second starts after the first commits and sees its writes', async (t) => {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  const boss = await startedBoss(resources, database);
  const pool = database.pool();
  await using first = new PostgresAgentStorage({
    database: storageDatabase(pool),
    pool,
    boss,
  });
  await first.initialize();
  const storePool = database.pool();
  await using second = new PostgresAgentStorage({
    database: storageDatabase(storePool),
    pool: storePool,
    boss,
  });
  await second.initialize();
  const tree = { userId: 'user-1', treeId: 'root' };
  const entered: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  const events: string[] = [];

  const holding = first.admit(tree, async (scope) => {
    await admitChild(scope, 'first-child');
    events.push('first entered');
    entered.resolve();
    await release.promise;
    events.push('first done');
  });
  await entered.promise;
  const waiting = second.admit(tree, async (scope) => {
    events.push('second entered');
    return (await scope.store.getChat('first-child'))?.userId;
  });
  const observer = database.pool();
  await waitFor(
    async () => {
      assert.ok(
        events.includes('second entered') ||
          (await advisoryWaiters(observer)) === 1,
      );
    },
    { signal: t.signal, interval: 25 },
  );
  const whileHeld = [...events];
  release.resolve();
  await holding;
  const seenBySecond = await waiting;

  assert.deepStrictEqual(
    { whileHeld, events, seenBySecond },
    {
      whileHeld: ['first entered'],
      events: ['first entered', 'first done', 'second entered'],
      seenBySecond: 'user-1',
    },
  );
});

test('an admission to another tree runs while one tree is held', async (t) => {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  const boss = await startedBoss(resources, database);
  const pool = database.pool();
  await using first = new PostgresAgentStorage({
    database: storageDatabase(pool),
    pool,
    boss,
  });
  await first.initialize();
  const storePool = database.pool();
  await using second = new PostgresAgentStorage({
    database: storageDatabase(storePool),
    pool: storePool,
    boss,
  });
  await second.initialize();
  const entered: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  const observer = database.pool();

  const holding = first.admit(
    { userId: 'user-1', treeId: 'held' },
    async () => {
      entered.resolve();
      await release.promise;
    },
  );
  await entered.promise;
  const other = second.admit(
    { userId: 'user-1', treeId: 'other' },
    async (scope) => {
      await admitChild(scope, 'other-child');
      return 'admitted';
    },
  );
  const watching = new AbortController();
  const waited = waitFor(
    async () => assert.equal(await advisoryWaiters(observer), 1),
    { signal: AbortSignal.any([t.signal, watching.signal]), interval: 25 },
  ).then(
    () => 'waited for the held tree',
    (error: unknown) => {
      // The watch is aborted below once the race is decided; any other failure is the test's.
      if (watching.signal.aborted) return 'stopped watching';
      throw error;
    },
  );
  const outcome = await Promise.race([other, waited]);
  watching.abort();
  await waited;
  release.resolve();
  await holding;
  await other;

  assert.deepStrictEqual(
    { outcome, committed: await admitted(second, 'other-child') },
    { outcome: 'admitted', committed: EVERYTHING },
  );
});

test('an admission refuses an idle wake and a settle intent while one of its store calls still runs an inner transaction, and stores neither', async (t) => {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  const boss = await startedBoss(resources, database);
  const pool = database.pool();
  await using storage = new PostgresAgentStorage({
    database: storageDatabase(pool),
    pool,
    boss,
    queue: { queue: 'tree' },
  });
  await storage.initialize();
  await storage.settleQueue('follow-up');
  await storage.store.createChat({ id: 'root', userId: 'user-1' });
  // Platform setup no storage operation exposes: another connection locks the
  // chat's row, so updateChat stays inside its inner transaction.
  const holder = await database.pool().connect();
  resources.defer(() => holder.release());
  await holder.query('BEGIN');
  await holder.query(
    `SELECT 1 FROM "public"."chats" WHERE id = 'root' FOR UPDATE`,
  );
  const outcomes: Record<string, string> = {};
  const record = (name: string, call: Promise<void>) =>
    call.then(
      () => {
        outcomes[name] = 'accepted';
      },
      (error: unknown) => {
        outcomes[name] = String(error);
      },
    );

  await storage.admit({ userId: 'user-1', treeId: 'root' }, async (scope) => {
    const update = scope.store.updateChat('root', () => ({ title: 'new' }));
    const calls = [
      record('wake', scope.sandboxIdleWakes.schedule(idleWake('root'))),
      record(
        'intent',
        scope.settleIntents.record('follow-up', crypto.randomUUID(), {
          conversation: { chatId: 'root', userId: 'user-1' },
          turnId: 'turn/root#1',
        }),
      ),
    ];
    try {
      // Both calls reach their statement with no round trip, as their queues
      // are in PgBoss's cache: before another connection can see updateChat
      // wait for the row. One that is not refused waits behind it.
      await waitFor(
        async () => {
          const { rows } = await holder.query(
            `SELECT pid FROM pg_stat_activity
             WHERE pg_backend_pid() = ANY (pg_blocking_pids(pid))`,
          );
          assert.equal(rows.length, 1);
        },
        { signal: t.signal, interval: 25 },
      );
    } finally {
      await holder.query('ROLLBACK');
      await Promise.all([update, ...calls]);
    }
  });

  const refusal =
    'TypeError: An inner transaction of the transaction runs: wait for its end, or run the call on the transaction that its work gets.';
  assert.deepStrictEqual(
    {
      outcomes,
      title: (await storage.store.getChat('root'))?.title,
      wakes: await boss.findJobs('tree-sandbox-idle'),
      intents: await boss.findJobs('tree-settle-follow-up'),
    },
    {
      outcomes: { wake: refusal, intent: refusal },
      title: 'new',
      wakes: [],
      intents: [],
    },
  );
});

test('mail, a turn activity, a tombstone, a digest and a sandbox use that an admission writes are gone when its work throws, and stored when it resolves', async () => {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  const boss = await startedBoss(resources, database);
  const pool = database.pool();
  await using storage = new PostgresAgentStorage({
    database: storageDatabase(pool),
    pool,
    boss,
  });
  await storage.initialize();
  const tree = { userId: 'user-1', treeId: 'root' };
  const recipient = { chatId: 'child', userId: 'user-1' };
  const write = async (scope: AdmissionScope, turnId: string) => {
    await scope.mailboxStore.enqueue(
      createInterAgentCommunication({
        author: { chatId: 'root', userId: 'user-1' },
        recipient,
        content: 'admitted',
      }),
    );
    await scope.mailboxStore.beginTurn(recipient, turnId);
    await scope.deletedConversations.add('gone', 1);
    await scope.admittedMessages.record(turnId, 'child', 'digest-1');
    await scope.sandboxUses.record('child', turnId);
  };
  const stored = async (turnId: string) => ({
    turn: await storage.mailboxStore.endTurn(recipient, turnId),
    gone: await storage.deletedConversations.has('gone'),
    ...(await storage.admit(tree, async (scope) => ({
      digest: await scope.admittedMessages.digestOf(turnId),
      usedAfter: (await scope.sandboxUses.lastUse('child'))?.turnId,
    }))),
  });

  await assert.rejects(
    storage.admit(tree, async (scope) => {
      await write(scope, 'turn/child#refused');
      throw new Error('admission refused');
    }),
    /admission refused/,
  );
  const refused = await stored('turn/child#refused');
  await storage.admit(tree, (scope) => write(scope, 'turn/child#admitted'));

  assert.deepStrictEqual(
    { refused, admitted: await stored('turn/child#admitted') },
    {
      refused: {
        turn: { hasPending: false, turnEnded: false },
        gone: false,
        digest: undefined,
        usedAfter: undefined,
      },
      admitted: {
        turn: { hasPending: true, turnEnded: true },
        gone: true,
        digest: 'digest-1',
        usedAfter: 'turn/child#admitted',
      },
    },
  );
});

test('an admission refuses mail, a tombstone, a digest and a sandbox use while one of its store calls still runs an inner transaction, and stores none of them', async (t) => {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  const boss = await startedBoss(resources, database);
  const pool = database.pool();
  await using storage = new PostgresAgentStorage({
    database: storageDatabase(pool),
    pool,
    boss,
  });
  await storage.initialize();
  await storage.store.createChat({ id: 'root', userId: 'user-1' });
  // Platform setup no storage operation exposes: another connection locks the
  // chat's row, so updateChat stays inside its inner transaction.
  const holder = await database.pool().connect();
  resources.defer(() => holder.release());
  await holder.query('BEGIN');
  await holder.query(
    `SELECT 1 FROM "public"."chats" WHERE id = 'root' FOR UPDATE`,
  );
  const recipient = { chatId: 'child', userId: 'user-1' };
  const outcomes: Record<string, string> = {};
  const record = (name: string, call: Promise<unknown>) =>
    call.then(
      () => {
        outcomes[name] = 'accepted';
      },
      (error: unknown) => {
        outcomes[name] = String(error);
      },
    );

  await storage.admit({ userId: 'user-1', treeId: 'root' }, async (scope) => {
    const update = scope.store.updateChat('root', () => ({ title: 'new' }));
    const calls = [
      record(
        'mail',
        scope.mailboxStore.enqueue(
          createInterAgentCommunication({
            author: { chatId: 'root', userId: 'user-1' },
            recipient,
            content: 'beside the update',
          }),
        ),
      ),
      record('tombstone', scope.deletedConversations.add('gone', 1)),
      record(
        'digest',
        scope.admittedMessages.record('turn/child#1', 'child', 'digest-1'),
      ),
      record('use', scope.sandboxUses.record('child', 'turn/child#1')),
    ];
    try {
      await waitFor(
        async () => {
          const { rows } = await holder.query(
            `SELECT pid FROM pg_stat_activity
             WHERE pg_backend_pid() = ANY (pg_blocking_pids(pid))`,
          );
          assert.equal(rows.length, 1);
        },
        { signal: t.signal, interval: 25 },
      );
    } finally {
      await holder.query('ROLLBACK');
      await Promise.all([update, ...calls]);
    }
  });

  const refusal =
    'TypeError: An inner transaction of the transaction runs: wait for its end, or run the call on the transaction that its work gets.';
  assert.deepStrictEqual(
    {
      outcomes,
      title: (await storage.store.getChat('root'))?.title,
      mail: await storage.mailboxStore.hasPending(recipient),
      gone: await storage.deletedConversations.has('gone'),
      ...(await storage.admit(
        { userId: 'user-1', treeId: 'root' },
        async (scope) => ({
          digest: await scope.admittedMessages.digestOf('turn/child#1'),
          use: await scope.sandboxUses.lastUse('child'),
        }),
      )),
    },
    {
      outcomes: {
        mail: refusal,
        tombstone: refusal,
        digest: refusal,
        use: refusal,
      },
      title: 'new',
      mail: false,
      gone: false,
      digest: undefined,
      use: undefined,
    },
  );
});

test('single reads of every bound part of one admission, sent at once, all run', async () => {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  const boss = await startedBoss(resources, database);
  const pool = database.pool();
  await using storage = new PostgresAgentStorage({
    database: storageDatabase(pool),
    pool,
    boss,
    queue: { queue: 'tree' },
  });
  await storage.initialize();

  const read = await storage.admit(
    { userId: 'user-1', treeId: 'root' },
    async (scope) => {
      const root = { chatId: 'root', userId: 'user-1' };
      await admitChild(scope, 'root');
      await scope.deletedConversations.add('gone', 1);
      await scope.admittedMessages.record('turn/root#1', 'root', 'digest-1');
      await scope.sandboxUses.record('root', 'turn/root#1');
      const [
        chat,
        stream,
        mail,
        turn,
        gone,
        kept,
        digest,
        noDigest,
        use,
        noUse,
      ] = await Promise.all([
        scope.store.getChat('root'),
        scope.streams.getStreamStatus('turn/root#1'),
        scope.mailboxStore.hasPendingTriggerTurn(root),
        scope.queue.getTurnActivity(root),
        scope.deletedConversations.has('gone'),
        scope.deletedConversations.has('root'),
        scope.admittedMessages.digestOf('turn/root#1'),
        scope.admittedMessages.digestOf('no-such-turn'),
        scope.sandboxUses.lastUse('root'),
        scope.sandboxUses.lastUse('no-such-chat'),
      ]);
      return {
        chat: chat?.id,
        stream,
        mail,
        turn,
        deleted: [gone, kept],
        digests: [digest, noDigest],
        uses: [use?.turnId, noUse],
      };
    },
  );

  assert.deepStrictEqual(read, {
    chat: 'root',
    stream: 'queued',
    mail: true,
    turn: 'queued',
    deleted: [true, false],
    digests: ['digest-1', undefined],
    uses: ['turn/root#1', undefined],
  });
});

test('two storages on one database whose turn queues differ each keep their sandbox idle wakes on a queue named after their turn queue and deliver only their own', async (t) => {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  const boss = await startedBoss(resources, database);
  const pool = database.pool();
  await using first = new PostgresAgentStorage({
    database: storageDatabase(pool),
    pool,
    boss,
    queue: { queue: 'tree-a' },
  });
  await first.initialize();
  const storePool = database.pool();
  await using second = new PostgresAgentStorage({
    database: storageDatabase(storePool),
    pool: storePool,
    boss,
    queue: { queue: 'tree-b' },
  });
  await second.initialize();
  const firstWake = idleWake('chat-a');
  const secondWake = idleWake('chat-b');

  await first.sandboxIdleWakes.schedule(firstWake);
  await second.sandboxIdleWakes.schedule(secondWake);
  const waiting = {
    first: (await boss.findJobs('tree-a-sandbox-idle')).map((job) => job.id),
    second: (await boss.findJobs('tree-b-sandbox-idle')).map((job) => job.id),
  };
  const delivered: Record<'first' | 'second', Wake<SandboxIdleWake>[]> = {
    first: [],
    second: [],
  };
  await using _first = await first.sandboxIdleWakes.consume(async (wake) => {
    delivered.first.push(wake);
  });
  await using _second = await second.sandboxIdleWakes.consume(async (wake) => {
    delivered.second.push(wake);
  });
  await waitFor(
    () => assert.equal(delivered.first.length + delivered.second.length, 2),
    { signal: t.signal, interval: 25 },
  );

  assert.deepStrictEqual(
    { waiting, delivered },
    {
      waiting: { first: [firstWake.id], second: [secondWake.id] },
      delivered: { first: [firstWake], second: [secondWake] },
    },
  );
});
