import { PostgresDatabase } from '@zukhruf/database/postgres';
import { test } from '@zukhruf/parameterized-test';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';

import { ContextStore, StreamStore } from '@deepagents/context';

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

void test.each([{ migrate: true }, { migrate: false }], ({ migrate }) =>
  test(`two context and two stream stores that provision at once on a schema of 7.122.3 with migrate ${String(migrate)} write nothing and read its chat and its stream`, async () => {
    await using server = await testPostgres.database();
    const pool = server.pool({ max: 4 });
    await pool.query(
      await readFile(
        join(
          import.meta.dirname,
          '../../src/testing/live-schema-7.122.3.fixture.sql',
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
        chats: new ContextStore(database),
        streams: new StreamStore(database),
      };
    });

    await Promise.all(
      [first, second].flatMap(({ chats, streams }) => [
        chats.provision(),
        streams.provision(),
      ]),
    );

    assert.equal(before.ledger.length, 32);
    assert.deepEqual(await schemaState(pool), before);
    assert.deepEqual(
      {
        chat: (await first.chats.getChat('old-chat'))?.title,
        messages: (await second.chats.getMessages('old-chat')).map(
          ({ id, data }) => ({ id, data }),
        ),
        found: (await first.chats.searchMessages('old-chat', 'harbour')).map(
          (hit) => hit.message.id,
        ),
        stream: await first.streams.getStream('old-stream'),
        chunks: await second.streams.getChunks('old-stream'),
      },
      {
        chat: 'Ferry',
        messages: [
          { id: 'old-1', data: 'which harbour' },
          { id: 'old-2', data: { text: 'the northern one' } },
        ],
        found: ['old-1'],
        stream: {
          id: 'old-stream',
          status: 'completed',
          createdAt: 1767225600000,
          startedAt: 1767225600000,
          finishedAt: 1767225601000,
          cancelRequestedAt: null,
          error: null,
        },
        chunks: [
          {
            streamId: 'old-stream',
            seq: 0,
            data: { type: 'text-delta', id: 't', delta: 'hi' },
            createdAt: 1767225600500,
          },
        ],
      },
    );
  }),
);

test('a store over a database that may not migrate rejects on an empty database and makes nothing', async () => {
  await using server = await testPostgres.database();
  const pool = server.pool();
  const store = new ContextStore(
    new PostgresDatabase(new NodePostgresQueryable(pool), {
      schema: 'zukhruf',
      migrate: false,
    }),
  );

  await assert.rejects(store.getChat('chat-1'), { name: 'SchemaDriftError' });

  const { rows } = await pool.query(
    `SELECT nspname FROM pg_namespace WHERE nspname = 'zukhruf'`,
  );
  assert.deepEqual(rows, []);
});
