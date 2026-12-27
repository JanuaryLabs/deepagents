import {
  PostgresDatabase,
  type PostgresDatabaseTransaction,
} from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import type { PostgresParameter } from '@zukhruf/sql/postgres';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { type Db, PgBoss } from 'pg-boss';
import { z } from 'zod';

import { PgBossTurnQueue, type TurnRef } from '@deepagents/agent';
import { ContextStore } from '@deepagents/context';
import {
  InterAgentCommunicationTypes,
  MailboxStore,
  createInterAgentCommunication,
} from '@deepagents/team';

/** A store whose tables are there: a store bound to a transaction never makes them. */
async function openPostgresMailbox(options: {
  pool: ConstructorParameters<typeof NodePostgresQueryable>[0];
  schema?: string;
}) {
  const store = new MailboxStore(
    new PostgresDatabase(new NodePostgresQueryable(options.pool), {
      schema: options.schema ?? 'public',
    }),
  );
  await store.provision();
  return store;
}

function databaseOver(pool: Pool): PostgresDatabase {
  return new PostgresDatabase(new NodePostgresQueryable(pool), {
    schema: 'public',
  });
}

const bossParameters = z.custom<PostgresParameter[]>();

/** pg-boss's `Db` over a transaction of the stores, as `PostgresAgentStorage.admit` makes it. */
function bossDatabase(tx: PostgresDatabaseTransaction): Db {
  return {
    executeSql: async (text, values = []) => ({
      rows: [...(await tx.queryable.query(text, bossParameters.parse(values)))],
    }),
  };
}

/** @zukhruf/sql refuses a call beside a running inner transaction. */
const OVERLAP = {
  name: 'TypeError',
  message:
    'An inner transaction of the transaction runs: wait for its end, or run the call on the transaction that its work gets.',
};

const testPostgres = new Postgres({ environment: process.env });

function mailboxTurn(chatId: string, n: number): TurnRef {
  return {
    kind: 'mailbox',
    streamId: `turn/${chatId}#${n}:${crypto.randomUUID()}`,
    chatId,
    userId: 'user-1',
  };
}

test('a turn pushed through a transaction that throws never reaches a worker, and one pushed through a committed transaction does', async (t) => {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  const pool = database.pool();
  const boss = new PgBoss({ connectionString: database.connectionString });
  boss.on('error', () => {});
  await boss.start();
  resources.defer(() => boss.stop({ graceful: false }));
  const queue = new PgBossTurnQueue(boss, {
    pollingIntervalSeconds: 0.5,
  });
  await queue.initialize();
  const refused = mailboxTurn('child', 1);
  const admitted = mailboxTurn('child', 2);
  const conversation = { chatId: 'child', userId: 'user-1' };

  await assert.rejects(
    databaseOver(pool).transaction(async (tx) => {
      await queue.bind(bossDatabase(tx)).push(refused);
      throw new Error('admission refused');
    }),
    /admission refused/,
  );
  const afterRollback = {
    activity: await queue.getTurnActivity(conversation),
    current: await queue.getCurrentTurn(conversation),
  };
  await databaseOver(pool).transaction(async (tx) => {
    await queue.bind(bossDatabase(tx)).push(admitted);
  });
  const seen: TurnRef[] = [];
  {
    await using _worker = await queue.consume(
      async (turn) => {
        seen.push(turn);
      },
      { onOrphaned: async () => {}, onSettled: async () => {} },
    );
    await waitFor(() => assert.equal(seen.length, 1), {
      signal: t.signal,
      interval: 25,
    });
  }

  assert.deepStrictEqual(
    { afterRollback, seen },
    {
      afterRollback: { activity: 'idle', current: undefined },
      seen: [admitted],
    },
  );
});

test('a bound queue counts the turn its transaction pushed while other connections still see none', async () => {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  const pool = database.pool();
  const boss = new PgBoss({ connectionString: database.connectionString });
  boss.on('error', () => {});
  await boss.start();
  resources.defer(() => boss.stop({ graceful: false }));
  const queue = new PgBossTurnQueue(boss);
  await queue.initialize();
  const conversation = { chatId: 'child', userId: 'user-1' };

  const inside = await databaseOver(pool).transaction(async (tx) => {
    const bound = queue.bind(bossDatabase(tx));
    const before = await bound.getTurnActivity(conversation);
    await bound.push(mailboxTurn('child', 1));
    return {
      before,
      after: await bound.getTurnActivity(conversation),
      elsewhere: await queue.getTurnActivity(conversation),
    };
  });

  assert.deepStrictEqual(
    { inside, afterCommit: await queue.getTurnActivity(conversation) },
    {
      inside: { before: 'idle', after: 'queued', elsewhere: 'idle' },
      afterCommit: 'queued',
    },
  );
});

test('a push through a bound queue is refused while an inner transaction of the same transaction runs, and the transaction commits without the turn', async () => {
  await using resources = new AsyncDisposableStack();
  const server = resources.use(await testPostgres.database());
  const pool = server.pool();
  const boss = new PgBoss({ connectionString: server.connectionString });
  boss.on('error', () => {});
  await boss.start();
  resources.defer(() => boss.stop({ graceful: false }));
  const queue = new PgBossTurnQueue(boss);
  await queue.initialize();
  const store = new ContextStore(databaseOver(pool));
  await store.provision();

  await databaseOver(pool).transaction(async (tx) => {
    const chat = store.bind(tx).createChat({ id: 'chat-1', userId: 'user-1' });
    await assert.rejects(
      queue.bind(bossDatabase(tx)).push(mailboxTurn('child', 1)),
      OVERLAP,
    );
    await chat;
  });

  assert.deepStrictEqual(
    {
      chat: (await store.getChat('chat-1'))?.id,
      activity: await queue.getTurnActivity({
        chatId: 'child',
        userId: 'user-1',
      }),
    },
    { chat: 'chat-1', activity: 'idle' },
  );
});

test('mail and a wake turn admitted together run on the transaction client alone, so a one-client pool that PgBoss shares completes', async () => {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  // Every caller (the stores, PgBoss and its queue-metadata lookups) shares
  // one connection: any of them reaching for the pool inside the transaction
  // waits for the connection the transaction holds, and times out.
  const pool = database.pool({ max: 1, connectionTimeoutMillis: 5_000 });
  const boss = new PgBoss({
    db: { executeSql: (text, values) => pool.query(text, values) },
  });
  boss.on('error', () => {});
  await boss.start();
  resources.defer(() => boss.stop({ graceful: false }));
  const queue = new PgBossTurnQueue(boss, { schema: 'pgboss' });
  await queue.initialize();
  const mailbox = await openPostgresMailbox({ pool });
  const child = { chatId: 'child', userId: 'user-1' };

  const inside = await databaseOver(pool).transaction(async (tx) => {
    const boundMailbox = mailbox.bind(tx);
    const boundQueue = queue.bind(bossDatabase(tx));
    await boundMailbox.enqueue({
      ...createInterAgentCommunication({
        author: { chatId: 'root', userId: 'user-1' },
        recipient: child,
        content: 'new task',
        type: InterAgentCommunicationTypes.NewTask,
      }),
      triggerTurn: true,
    });
    await boundQueue.push(mailboxTurn('child', 1));
    return {
      triggerPending: await boundMailbox.hasPendingTriggerTurn(child),
      activity: await boundQueue.getTurnActivity(child),
    };
  });

  assert.deepStrictEqual(
    {
      inside,
      triggerPending: await mailbox.hasPendingTriggerTurn(child),
      activity: await queue.getTurnActivity(child),
    },
    {
      inside: { triggerPending: true, activity: 'queued' },
      triggerPending: true,
      activity: 'queued',
    },
  );
});

test('a turn pushed through a bound queue that another process made after this PgBoss started runs on the transaction client alone, so a one-client pool completes', async () => {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  // The transaction holds the one connection: a read of the queue's metadata
  // inside it waits for that connection, and times out.
  const pool = database.pool({ max: 1, connectionTimeoutMillis: 5_000 });
  const boss = new PgBoss({
    db: { executeSql: (text, values) => pool.query(text, values) },
  });
  boss.on('error', () => {});
  await boss.start();
  resources.defer(() => boss.stop({ graceful: false }));
  const peerBoss = new PgBoss({ connectionString: database.connectionString });
  peerBoss.on('error', () => {});
  await peerBoss.start();
  resources.defer(() => peerBoss.stop({ graceful: false }));
  const peer = new PgBossTurnQueue(peerBoss);
  await peer.initialize();
  const queue = new PgBossTurnQueue(boss, { schema: 'pgboss' });
  const pushed = mailboxTurn('child', 1);

  await queue.initialize();
  await databaseOver(pool).transaction((tx) =>
    queue.bind(bossDatabase(tx)).push(pushed),
  );

  assert.deepStrictEqual(
    await peer.getCurrentTurn({ chatId: 'child', userId: 'user-1' }),
    pushed,
  );
});
