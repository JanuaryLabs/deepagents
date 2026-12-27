import { PostgresDatabase } from '@zukhruf/database/postgres';
import { test } from '@zukhruf/parameterized-test';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { PgBoss } from 'pg-boss';

import { AdmittedMessageStore, PostgresAgentStorage } from '@deepagents/agent';
import { DeletedConversationStore } from '@deepagents/sessions';
import { MailboxStore, createInterAgentCommunication } from '@deepagents/team';

const testPostgres = new Postgres({ environment: process.env });

/** What a provision that writes would change: the ledger with its times, and the file of each table. */
async function schemaState(pool: Pool) {
  const ledger = await pool.query<Record<string, unknown>>(
    `SELECT kind, name, checksum, owner, applied_at
       FROM zukhruf.zukhruf_schema_drift ORDER BY kind, name`,
  );
  const files = await pool.query<Record<string, unknown>>(
    `SELECT relname, relfilenode FROM pg_class
      WHERE relnamespace = 'zukhruf'::regnamespace AND relkind IN ('r', 'i')
      ORDER BY relname`,
  );
  return { ledger: ledger.rows, files: files.rows };
}

/** A database with the dump of @deepagents/agent 7.122.3, which @deepagents/context has. */
async function liveDatabase() {
  const server = await testPostgres.database();
  await server
    .pool()
    .query(
      await readFile(
        join(
          import.meta.dirname,
          '../../../context/src/testing/live-schema-7.122.3.fixture.sql',
        ),
        'utf8',
      ),
    );
  return server;
}

// The release made the tables of every store but the sandbox uses. The
// live-schema test of @deepagents/context proves the stores of that package,
// which cannot import these.
void test.each([{ migrate: true }, { migrate: false }], ({ migrate }) =>
  test(`two mailboxes, two stores of tombstones and two of admitted digests that provision at once on a schema of 7.122.3 with migrate ${String(migrate)} write nothing and run on its tables`, async () => {
    await using server = await liveDatabase();
    const pool = server.pool({ max: 4 });
    const before = await schemaState(pool);
    const [first, second] = [1, 2].map(() => {
      const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
        schema: 'zukhruf',
        migrate,
      });
      return {
        mailbox: new MailboxStore(database),
        tombstones: new DeletedConversationStore(database),
        digests: new AdmittedMessageStore(database),
      };
    });

    await Promise.all(
      [first, second].flatMap(({ mailbox, tombstones, digests }) => [
        mailbox.provision(),
        tombstones.provision(),
        digests.provision(),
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
    await first.digests.record('turn-1', 'old-chat', 'digest-1');
    assert.deepEqual(
      {
        mail: await second.mailbox.drain(recipient),
        gone: await second.tombstones.has('gone'),
        kept: await second.tombstones.has('old-chat'),
        digest: await second.digests.digestOf('turn-1'),
      },
      { mail: [mail], gone: true, kept: false, digest: 'digest-1' },
    );
  }),
);

test('two storages that start at once on a schema of 7.122.3 make the table of the sandbox uses, which it lacks, and change nothing else, its messages read back, and a later start writes nothing', async () => {
  await using resources = new AsyncDisposableStack();
  const server = resources.use(await liveDatabase());
  const pool = server.pool({ max: 4 });
  const boss = new PgBoss({ connectionString: server.connectionString });
  boss.on('error', () => {});
  await boss.start();
  resources.defer(() => boss.stop({ graceful: false }));
  const before = await schemaState(pool);
  const started = async () => {
    const storage = resources.use(
      new PostgresAgentStorage({
        database: new PostgresDatabase(new NodePostgresQueryable(pool), {
          schema: 'zukhruf',
        }),
        pool,
        boss,
      }),
    );
    await storage.initialize();
    return storage;
  };
  const isNew = (name: unknown) =>
    String(name).includes('zukhruf_sandbox_uses');

  const [storage] = await Promise.all([started(), started()]);

  const after = await schemaState(pool);
  assert.deepEqual(
    {
      ledger: after.ledger.filter(({ name }) => !isNew(name)),
      files: after.files.filter(({ relname }) => !isNew(relname)),
      made: after.ledger
        .filter(({ name }) => isNew(name))
        .map(({ name, checksum, owner }) => ({ name, checksum, owner })),
    },
    {
      ...before,
      made: [
        {
          name: 'zukhruf.zukhruf_sandbox_uses',
          // The published 7.129.0 made the same row: with another checksum the
          // table of its hosts is stale. The dump pins those of the other tables.
          checksum:
            '28b1cab28496c9ddadccf3e99e10fa67e848b16c1a086f369ba4d6c90e843c71',
          owner: '@deepagents/agent/sandbox-uses',
        },
      ],
    },
  );
  assert.deepEqual(
    (await storage.store.getMessages('old-chat')).map(({ id, data }) => ({
      id,
      data,
    })),
    [
      { id: 'old-1', data: 'which harbour' },
      { id: 'old-2', data: { text: 'the northern one' } },
    ],
  );
  await started();
  assert.deepEqual(await schemaState(pool), after);
});
