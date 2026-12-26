import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PostgresStoreDatabase } from '@deepagents/context';
import {
  PostgresMailboxStore,
  createInterAgentCommunication,
} from '@deepagents/team';

/** Installs the mailbox tables in the schema, as a host does at deploy, then opens the store. */
async function openPostgresMailbox(
  options: Parameters<typeof PostgresMailboxStore.open>[0],
) {
  const { schema } = new PostgresStoreDatabase(options.pool, options.schema);
  await PostgresMailboxStore.declaration(schema).apply(
    new NodePostgresQueryable(options.pool),
    { rows: 'keep' },
  );
  return PostgresMailboxStore.open(options);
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
  const database = new PostgresStoreDatabase(pool);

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

test('an inner transaction on a bound mailbox joins the outer one, which keeps its mail when the work swallows its throw', async () => {
  await using server = await testPostgres.database();
  const pool = server.pool();
  const mailbox = await openPostgresMailbox({ pool });
  const database = new PostgresStoreDatabase(pool);

  await database.transaction(async (tx) => {
    await mailbox.bind(tx).enqueue(mail('before'));
    await assert.rejects(
      database.bind(tx).transaction(async (inner) => {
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

test("a bound store holds the recipient's lock until its transaction ends, so another worker's drain waits and then sees the mail", async (t) => {
  await using database = await testPostgres.database();
  const pool = database.pool();
  const mailbox = await openPostgresMailbox({ pool });
  const otherWorker = await openPostgresMailbox({
    pool: database.pool(),
  });
  let drained: Promise<string[]> | undefined;

  await new PostgresStoreDatabase(pool).transaction(async (tx) => {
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
