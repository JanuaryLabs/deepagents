import { PostgresDatabase } from '@zukhruf/database/postgres';
import { test } from '@zukhruf/parameterized-test';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';

import { DeletedConversationStore } from '@deepagents/sessions';
import { MailboxStore, createInterAgentCommunication } from '@deepagents/team';

const testPostgres = new Postgres({ environment: process.env });

/** What a provision that writes would change: the ledger with its times, and the file of each table. */
async function schemaState(pool: Pool) {
  const ledger = await pool.query(
    `SELECT kind, name, checksum, owner, applied_at
       FROM zukhruf.zukhruf_schema_drift ORDER BY kind, name`,
  );
  const files = await pool.query(
    `SELECT relname, relfilenode FROM pg_class
      WHERE relnamespace = 'zukhruf'::regnamespace AND relkind IN ('r', 'i')
      ORDER BY relname`,
  );
  return { ledger: ledger.rows, files: files.rows };
}

// The dump is of @deepagents/agent 7.122.3, which made the tables of every
// store. @deepagents/context has it, and its live-schema test proves the
// stores of that package, which cannot import these two.
void test.each([{ migrate: true }, { migrate: false }], ({ migrate }) =>
  test(`two mailboxes and two stores of tombstones that provision at once on a schema of 7.122.3 with migrate ${String(migrate)} write nothing and run on its tables`, async () => {
    await using server = await testPostgres.database();
    const pool = server.pool({ max: 4 });
    await pool.query(
      await readFile(
        join(
          import.meta.dirname,
          '../../../context/src/testing/live-schema-7.122.3.fixture.sql',
        ),
        'utf8',
      ),
    );
    const before = await schemaState(pool);
    const [first, second] = [1, 2].map(() => {
      const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
        schema: 'zukhruf',
        migrate,
      });
      return {
        mailbox: new MailboxStore(database),
        tombstones: new DeletedConversationStore(database),
      };
    });

    await Promise.all(
      [first, second].flatMap(({ mailbox, tombstones }) => [
        mailbox.provision(),
        tombstones.provision(),
      ]),
    );

    assert.equal(before.ledger.length, 32);
    assert.deepEqual(await schemaState(pool), before);
    const recipient = { chatId: 'old-chat', userId: 'user-1' };
    const mail = createInterAgentCommunication({
      author: { chatId: 'root', userId: 'user-1' },
      recipient,
      content: 'new mail',
    });
    await first.mailbox.enqueue(mail);
    await first.tombstones.add('gone', 1);
    assert.deepEqual(
      {
        mail: await second.mailbox.drain(recipient),
        gone: await second.tombstones.has('gone'),
        kept: await second.tombstones.has('old-chat'),
      },
      { mail: [mail], gone: true, kept: false },
    );
  }),
);
