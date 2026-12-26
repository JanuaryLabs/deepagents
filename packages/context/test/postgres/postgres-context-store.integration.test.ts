import { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import pg from 'pg';

import {
  PostgresContextStore,
  PostgresStoreDatabase,
  type PostgresStoreOptions,
} from '@deepagents/context';

/** Applies the store's declaration, as a host does before it opens the store. */
async function withPostgresContextTables(
  options: PostgresStoreOptions,
): Promise<PostgresStoreOptions> {
  const database = new PostgresStoreDatabase(options.pool, options.schema);
  await PostgresContextStore.declaration(database.schema).apply(
    new NodePostgresQueryable(options.pool),
    { rows: 'keep' },
  );
  return options;
}

const testPostgres = new Postgres({ environment: process.env });

/**
 * Integration tests for PostgreSQL ContextStore.
 *
 * These tests require Docker to be installed and running.
 * Tests fail explicitly if Docker is not available.
 */
describe('PostgreSQL ContextStore Integration', () => {
  describe('Transactions', () => {
    it('rejects with the error that ended the transaction when its connection dies, not with the failed rollback', async (t) => {
      await using container = await testPostgres.database();
      const pool = container.pool({ application_name: 'store-under-test' });
      const blocker = new pg.Client({
        connectionString: container.connectionString,
      });
      await blocker.connect();
      try {
        const store = await PostgresContextStore.open(
          await withPostgresContextTables({ pool }),
        );
        await store.createChat({ id: 'chat-tx', userId: 'user-1' });
        await blocker.query('BEGIN');
        await blocker.query(
          'SELECT 1 FROM "public"."chats" WHERE id = $1 FOR UPDATE',
          ['chat-tx'],
        );

        const update = store.updateChat('chat-tx', () => ({
          title: 'renamed',
        }));
        const waiting = await waitFor(
          async () => {
            const { rows } = await blocker.query<{ pid: number }>(
              `SELECT pid FROM pg_stat_activity
                WHERE datname = current_database()
                  AND application_name = 'store-under-test'
                  AND wait_event_type = 'Lock'`,
            );
            assert.strictEqual(rows.length, 1);
            return rows[0].pid;
          },
          { signal: t.signal },
        );
        // The update can reject before the blocker hears that the kill was sent.
        await Promise.all([
          assert.rejects(update, { name: 'PostgresError', sqlState: '57P01' }),
          blocker.query('SELECT pg_terminate_backend($1)', [waiting]),
        ]);
      } finally {
        await blocker.end();
      }
    });
  });

  describe('Opening', () => {
    it('opens an existing schema while other stores open it at the same time', async () => {
      await using container = await testPostgres.database();
      const schema = `open_${randomUUID().replaceAll('-', '_')}`;
      await PostgresContextStore.open(
        await withPostgresContextTables({
          pool: container.pool(),
          schema,
        }),
      );

      // Each opener applies the declaration first, as every host process does
      // at start, so six at once make the overlap of their applies dependable.
      const results = await Promise.allSettled(
        Array.from({ length: 6 }, async () =>
          PostgresContextStore.open(
            await withPostgresContextTables({
              pool: container.pool(),
              schema,
            }),
          ),
        ),
      );
      const stores = results.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : [],
      );
      assert.deepStrictEqual(
        results.map((result): unknown =>
          result.status === 'fulfilled' ? 'opened' : result.reason,
        ),
        Array.from({ length: 6 }, () => 'opened'),
      );
      await stores[0].createChat({ id: 'chat-open', userId: 'user-1' });
      assert.strictEqual(
        (await stores[5].getChat('chat-open'))?.id,
        'chat-open',
      );
    });

    it('keeps the messages of tables that keep message data as jsonb when the declaration is applied', async () => {
      await using container = await testPostgres.database();
      const pool = container.pool();
      const database = new PostgresStoreDatabase(pool);
      const current = PostgresContextStore.declaration(database.schema);
      const jsonbDeclaration = new PostgresDeclaration(
        current.statements.map((statement) =>
          statement.replace(/data JSONB? NOT NULL/, 'data JSONB NOT NULL'),
        ),
        { name: '@deepagents/context/store', ledgerSchema: database.schema },
      );
      await jsonbDeclaration.apply(new NodePostgresQueryable(pool), {
        rows: 'keep',
      });
      await pool.query(
        `INSERT INTO "${database.schema}"."chats" (id, userId) VALUES ($1, $2)`,
        ['chat-jsonb', 'user-1'],
      );
      await pool.query(
        `INSERT INTO "${database.schema}"."messages" (id, chatId, parentId, name, type, data, createdAt)
         VALUES ($1, $2, NULL, $3, $4, $5, $6)`,
        [
          'msg-jsonb',
          'chat-jsonb',
          'user',
          'message',
          JSON.stringify({ text: 'kept' }),
          1,
        ],
      );

      await current.apply(new NodePostgresQueryable(pool), { rows: 'keep' });
      const after = await PostgresContextStore.open({ pool });

      assert.deepStrictEqual((await after.getMessage('msg-jsonb'))?.data, {
        text: 'kept',
      });
      const { rows } = await pool.query<{ data_type: string }>(
        `SELECT data_type FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'messages'
            AND column_name = 'data'`,
        [database.schema],
      );
      assert.deepStrictEqual(rows, [{ data_type: 'json' }]);
    });

    it('creates a new schema while other stores create it at the same time', async () => {
      await using container = await testPostgres.database();
      const schema = `open_${randomUUID().replaceAll('-', '_')}`;

      const results = await Promise.allSettled(
        Array.from({ length: 3 }, async () =>
          PostgresContextStore.open(
            await withPostgresContextTables({
              pool: container.pool(),
              schema,
            }),
          ),
        ),
      );
      const stores = results.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : [],
      );
      assert.deepStrictEqual(
        results.map((result): unknown =>
          result.status === 'fulfilled' ? 'opened' : result.reason,
        ),
        ['opened', 'opened', 'opened'],
      );
      await stores[0].createChat({ id: 'chat-new', userId: 'user-1' });
      assert.strictEqual((await stores[2].getChat('chat-new'))?.id, 'chat-new');
    });
  });

  // ==========================================================================
  // Message Operations
  // ==========================================================================

  describe('Message Operations', () => {
    it('serializes concurrent chat updaters from independent stores', async () => {
      await using container = await testPostgres.database();

      const first = await PostgresContextStore.open(
        await withPostgresContextTables({
          pool: container.pool(),
        }),
      );
      const second = await PostgresContextStore.open(
        await withPostgresContextTables({
          pool: container.pool(),
        }),
      );
      await first.createChat({ id: 'chat-cas', userId: 'user-1' });
      await Promise.all([
        first.updateChat('chat-cas', (chat) => ({
          metadata: { ...chat.metadata, firstKey: 'first' },
        })),
        second.updateChat('chat-cas', (chat) => ({
          metadata: { ...chat.metadata, secondKey: 'second' },
        })),
      ]);
      assert.deepStrictEqual((await first.getChat('chat-cas'))?.metadata, {
        firstKey: 'first',
        secondKey: 'second',
      });
    });
  });

  // ==========================================================================
  // PostgreSQL-Specific Tests
  // ==========================================================================

  describe('PostgreSQL-Specific', () => {
    describe('JSONB Metadata', () => {
      it('should filter by string metadata value', async () => {
        await using container = await testPostgres.database();

        const store = await PostgresContextStore.open(
          await withPostgresContextTables({
            pool: container.pool(),
          }),
        );
        await store.createChat({
          id: 'chat-meta-string',
          userId: 'user-meta-test',
          metadata: { category: 'support' },
        });

        await store.createChat({
          id: 'chat-meta-string-2',
          userId: 'user-meta-test',
          metadata: { category: 'sales' },
        });

        const results = await store.listChats({
          userId: 'user-meta-test',
          metadata: { key: 'category', value: 'support' },
        });

        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].id, 'chat-meta-string');
      });

      it('should filter by boolean metadata value', async () => {
        await using container = await testPostgres.database();

        const store = await PostgresContextStore.open(
          await withPostgresContextTables({
            pool: container.pool(),
          }),
        );
        await store.createChat({
          id: 'chat-meta-bool-true',
          userId: 'user-bool-test',
          metadata: { active: true },
        });

        await store.createChat({
          id: 'chat-meta-bool-false',
          userId: 'user-bool-test',
          metadata: { active: false },
        });

        const activeChats = await store.listChats({
          userId: 'user-bool-test',
          metadata: { key: 'active', value: true },
        });

        assert.strictEqual(activeChats.length, 1);
        assert.strictEqual(activeChats[0].id, 'chat-meta-bool-true');

        const inactiveChats = await store.listChats({
          userId: 'user-bool-test',
          metadata: { key: 'active', value: false },
        });

        assert.strictEqual(inactiveChats.length, 1);
        assert.strictEqual(inactiveChats[0].id, 'chat-meta-bool-false');
      });

      it('should filter by number metadata value', async () => {
        await using container = await testPostgres.database();

        const store = await PostgresContextStore.open(
          await withPostgresContextTables({
            pool: container.pool(),
          }),
        );
        await store.createChat({
          id: 'chat-meta-num-1',
          userId: 'user-num-test',
          metadata: { priority: 1 },
        });

        await store.createChat({
          id: 'chat-meta-num-2',
          userId: 'user-num-test',
          metadata: { priority: 2 },
        });

        const results = await store.listChats({
          userId: 'user-num-test',
          metadata: { key: 'priority', value: 1 },
        });

        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].id, 'chat-meta-num-1');
      });
    });
  });
});
