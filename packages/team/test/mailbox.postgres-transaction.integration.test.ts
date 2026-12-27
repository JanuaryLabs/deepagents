import { untilAborted } from '@zukhruf/async';
import {
  PostgresDatabase,
  PostgresDatabaseTransaction,
} from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';

import { ContextStore } from '@deepagents/context';
import { MailboxStore, createInterAgentCommunication } from '@deepagents/team';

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

const testPostgres = new Postgres({ environment: process.env });

const root = { chatId: 'root', userId: 'user-1' };
const researcher = { chatId: 'researcher', userId: 'user-1' };

function mail(content: string) {
  return createInterAgentCommunication({
    author: root,
    recipient: researcher,
    content,
  });
}

test('mail written through a store bound to a transaction is gone when the transaction throws and kept when it commits', async () => {
  await using server = await testPostgres.database();
  const pool = server.pool();
  const mailbox = await openPostgresMailbox({ pool });
  const database = databaseOver(pool);

  await assert.rejects(
    database.transaction(async (tx) => {
      const bound = mailbox.bind(tx);
      await bound.beginTurn(researcher, 'refused-turn');
      await bound.enqueue(mail('refused'));
      throw new Error('admission refused');
    }),
    /admission refused/,
  );
  const afterRollback = {
    pending: await mailbox.hasPending(researcher),
    recipientActive: (await mailbox.enqueue(mail('probe'))).recipientActive,
  };
  await mailbox.drain(researcher);

  await database.transaction(async (tx) => {
    await mailbox.bind(tx).enqueue(mail('admitted'));
  });

  assert.deepStrictEqual(
    {
      afterRollback,
      afterCommit: (await mailbox.drain(researcher)).map(
        ({ content }) => content,
      ),
    },
    {
      afterRollback: { pending: false, recipientActive: false },
      afterCommit: ['admitted'],
    },
  );
});

test("a mailbox bound to a transaction of a database on another schema stores mail in the mailbox's own schema, and commits and rolls back with the transaction", async () => {
  await using server = await testPostgres.database();
  const pool = server.pool();
  const one = await openPostgresMailbox({ pool, schema: 'one' });
  // The same tables, so that a write to the wrong schema would succeed.
  const two = await openPostgresMailbox({ pool, schema: 'two' });
  const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
    schema: 'two',
  });
  const stored = async () => ({
    one: (await one.drain(researcher)).map(({ content }) => content),
    two: (await two.drain(researcher)).map(({ content }) => content),
  });

  await assert.rejects(
    database.transaction(async (tx) => {
      await one.bind(tx).enqueue(mail('refused'));
      throw new Error('admission refused');
    }),
    /admission refused/,
  );
  const afterRollback = await stored();
  await database.transaction((tx) => one.bind(tx).enqueue(mail('admitted')));

  assert.deepStrictEqual(
    { afterRollback, afterCommit: await stored() },
    {
      afterRollback: { one: [], two: [] },
      afterCommit: { one: ['admitted'], two: [] },
    },
  );
});

test("a mailbox bound to a transaction of a database on another schema holds the lock of the recipient in the mailbox's own schema: an unbound verb of that mailbox waits, and a mailbox on the transaction's schema does not", async (t) => {
  await using server = await testPostgres.database();
  const pool = server.pool();
  const one = await openPostgresMailbox({ pool, schema: 'one' });
  const two = await openPostgresMailbox({ pool, schema: 'two' });
  const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
    schema: 'two',
  });
  const waiting = async () => {
    const { rows } = await pool.query<{ waiting: number }>(
      `SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    return rows[0]?.waiting;
  };
  const events: string[] = [];
  const drain = async () => {
    const drained = await one.drain(researcher);
    events.push('drained');
    return drained.map(({ content }) => content);
  };

  const { drained, whileHeld } = await database.transaction(async (tx) => {
    await one.bind(tx).enqueue(mail('admitted'));
    const drained = drain();
    await waitFor(
      async () => assert.ok(events.length > 0 || (await waiting()) === 1),
      { signal: t.signal, interval: 25 },
    );
    const whileHeld = [...events];
    if (whileHeld.length === 0) {
      await untilAborted(two.enqueue(mail('elsewhere')), t.signal);
    }
    return { drained: { value: drained }, whileHeld };
  });

  assert.deepStrictEqual(
    {
      whileHeld,
      one: await drained.value,
      two: (await two.drain(researcher)).map(({ content }) => content),
    },
    { whileHeld: [], one: ['admitted'], two: ['elsewhere'] },
  );
});

test('an inner transaction on a bound mailbox joins the outer one, which keeps its mail when the work swallows its throw', async () => {
  await using server = await testPostgres.database();
  const pool = server.pool();
  const mailbox = await openPostgresMailbox({ pool });
  const database = databaseOver(pool);

  await database.transaction(async (tx) => {
    await mailbox.bind(tx).enqueue(mail('before'));
    await assert.rejects(
      tx.queryable.transaction(async (queryable) => {
        const inner = new PostgresDatabaseTransaction(queryable, tx);
        await mailbox.bind(inner).enqueue(mail('inner'));
        throw new Error('inner refused');
      }),
      /inner refused/,
    );
    await mailbox.bind(tx).enqueue(mail('after'));
  });

  assert.deepStrictEqual(
    (await mailbox.drain(researcher)).map(({ content }) => content),
    ['before', 'inner', 'after'],
  );
});

test('a call of a bound mailbox or chat store beside a running inner transaction of the other one is refused, in both directions', async () => {
  await using server = await testPostgres.database();
  const pool = server.pool();
  const mailbox = await openPostgresMailbox({ pool });
  const chats = new ContextStore(databaseOver(pool));
  await chats.provision();
  const overlap = {
    name: 'TypeError',
    message:
      'An inner transaction of the transaction runs: wait for its end, or run the call on the transaction that its work gets.',
  };

  await databaseOver(pool).transaction(async (tx) => {
    const chat = chats.bind(tx).createChat({ id: 'chat-1', userId: 'user-1' });
    await assert.rejects(
      mailbox.bind(tx).hasPendingTriggerTurn(researcher),
      overlap,
    );
    await chat;
    const sent = mailbox.bind(tx).enqueue(mail('admitted'));
    await assert.rejects(chats.bind(tx).getChat('chat-1'), overlap);
    await sent;
  });

  assert.deepStrictEqual(
    {
      chat: (await chats.getChat('chat-1'))?.id,
      mail: (await mailbox.drain(researcher)).map(({ content }) => content),
    },
    { chat: 'chat-1', mail: ['admitted'] },
  );
});

test("a bound store holds the recipient's lock until its transaction ends, so another worker's drain waits and then sees the mail", async (t) => {
  await using database = await testPostgres.database();
  const pool = database.pool();
  const mailbox = await openPostgresMailbox({ pool });
  const otherWorker = await openPostgresMailbox({
    pool: database.pool(),
  });
  let drained: Promise<string[]> | undefined;

  await databaseOver(pool).transaction(async (tx) => {
    await mailbox.bind(tx).enqueue(mail('admitted'));
    drained = otherWorker
      .drain(researcher)
      .then((items) => items.map(({ content }) => content));
    await waitFor(
      async () => {
        const { rows } = await pool.query<{ waiting: number }>(
          `SELECT count(*)::int AS waiting FROM pg_locks
            WHERE locktype = 'advisory' AND NOT granted
              AND database = (SELECT oid FROM pg_database
                               WHERE datname = current_database())`,
        );
        assert.equal(rows[0]?.waiting, 1);
      },
      {
        signal: t.signal,
        interval: 25,
      },
    );
  });

  assert.deepStrictEqual(await drained, ['admitted']);
});
