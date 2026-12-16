import { untilAborted } from '@zukhruf/async';
import { SqlServerDataSource } from '@zukhruf/sql/sqlserver';
import { SqlServer } from '@zukhruf/testing/sqlserver';
import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  SqlServerContextStore,
  type SqlServerStoreOptions,
} from '@deepagents/context';

import { waitForFtsReady } from './wait-for-fts-ready.ts';

/** Applies the store's declaration, as a host does before it opens the store. */
async function withSqlServerContextTables(
  options: SqlServerStoreOptions,
): Promise<SqlServerStoreOptions> {
  await SqlServerContextStore.declaration(options.schema).apply(
    options.queryable,
    { rows: 'keep' },
  );
  return options;
}

const testSqlServer = new SqlServer({ environment: process.env });

/**
 * Integration tests for SQL Server ContextStore.
 *
 * These tests require Docker to be installed and running.
 * Tests fail explicitly if Docker is not available.
 */
describe('SQL Server ContextStore Integration', () => {
  // ==========================================================================
  // Message Operations
  // ==========================================================================

  describe('Message Operations', () => {
    it('serializes concurrent chat updaters from independent stores', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);

      const first = await SqlServerContextStore.open(
        await withSqlServerContextTables({
          queryable: dataSource,
        }),
      );
      const second = await SqlServerContextStore.open(
        await withSqlServerContextTables({
          queryable: dataSource,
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
  // Search Operations (CONTAINSTABLE)
  // ==========================================================================

  describe('Search Operations', () => {
    it('should return ranked results', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);

      const store = await SqlServerContextStore.open(
        await withSqlServerContextTables({
          queryable: dataSource,
        }),
      );
      await store.createChat({ id: 'chat-rank', userId: 'user-1' });

      await store.addMessage({
        id: 'rank-msg-1',
        chatId: 'chat-rank',
        parentId: null,
        name: 'user',
        data: 'I need to change my settings',
        createdAt: Date.now(),
      });

      await store.addMessage({
        id: 'rank-msg-2',
        chatId: 'chat-rank',
        parentId: 'rank-msg-1',
        name: 'assistant',
        data: 'Settings settings settings are important',
        createdAt: Date.now(),
      });

      // Wait for full-text index to populate (SQL Server FTS is async)
      await waitForFtsReady(dataSource);

      const results = await store.searchMessages('chat-rank', 'settings');

      assert.ok(results.length > 0);

      // Results should have a rank
      assert.ok(results.every((r) => typeof r.rank === 'number'));
    });

    it('should return snippets', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);

      const store = await SqlServerContextStore.open(
        await withSqlServerContextTables({
          queryable: dataSource,
        }),
      );
      await store.createChat({ id: 'chat-snippet', userId: 'user-1' });

      await store.addMessage({
        id: 'snippet-msg-1',
        chatId: 'chat-snippet',
        parentId: null,
        name: 'user',
        data: 'How do I configure my settings?',
        createdAt: Date.now(),
      });

      // Wait for full-text index to populate (SQL Server FTS is async)
      await waitForFtsReady(dataSource);

      const results = await store.searchMessages('chat-snippet', 'configure');

      assert.ok(results.length > 0);
      assert.ok(results[0].snippet);
    });
  });

  // ==========================================================================
  // Data Source Sharing
  // ==========================================================================

  describe('Data Source Sharing', () => {
    it('should allow two store instances to share the same data source', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);

      const store1 = await SqlServerContextStore.open(
        await withSqlServerContextTables({ queryable: dataSource }),
      );
      const store2 = await SqlServerContextStore.open(
        await withSqlServerContextTables({ queryable: dataSource }),
      );

      await store1.createChat({
        id: 'chat-shared-1',
        userId: 'user-1',
      });

      const chat = await store2.getChat('chat-shared-1');
      assert.ok(chat);
      assert.strictEqual(chat.id, 'chat-shared-1');
    });
  });

  // ==========================================================================
  // Schema Support
  // ==========================================================================

  describe('Schema Support', () => {
    it('should create tables in a custom schema', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);

      const store = await SqlServerContextStore.open(
        await withSqlServerContextTables({
          queryable: dataSource,
          schema: 'custom_schema',
        }),
      );
      await store.createChat({
        id: 'chat-custom-schema',
        userId: 'user-1',
        title: 'Custom Schema Chat',
      });

      const chat = await store.getChat('chat-custom-schema');
      assert.ok(chat);
      assert.strictEqual(chat.title, 'Custom Schema Chat');

      const tables = await dataSource.query(
        `
          SELECT TABLE_SCHEMA, TABLE_NAME
          FROM INFORMATION_SCHEMA.TABLES
          WHERE TABLE_SCHEMA = 'custom_schema'
        `,
        {},
      );
      assert.ok(tables.length > 0);
      assert.ok(tables.every((r) => r.TABLE_SCHEMA === 'custom_schema'));
    });

    it('should isolate two stores with different schemas', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);

      const storeA = await SqlServerContextStore.open(
        await withSqlServerContextTables({
          queryable: dataSource,
          schema: 'schema_a',
        }),
      );
      const storeB = await SqlServerContextStore.open(
        await withSqlServerContextTables({
          queryable: dataSource,
          schema: 'schema_b',
        }),
      );

      await storeA.createChat({
        id: 'chat-iso',
        userId: 'user-1',
        title: 'Schema A Chat',
      });

      await storeB.createChat({
        id: 'chat-iso',
        userId: 'user-1',
        title: 'Schema B Chat',
      });

      const chatA = await storeA.getChat('chat-iso');
      const chatB = await storeB.getChat('chat-iso');

      assert.ok(chatA);
      assert.ok(chatB);
      assert.strictEqual(chatA.title, 'Schema A Chat');
      assert.strictEqual(chatB.title, 'Schema B Chat');
    });

    it('should create schema in sys.schemas', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);

      await SqlServerContextStore.open(
        await withSqlServerContextTables({
          queryable: dataSource,
          schema: 'ddl_created_schema',
        }),
      );
      assert.deepStrictEqual(
        await dataSource.query(
          `SELECT name FROM sys.schemas WHERE name = 'ddl_created_schema'`,
          {},
        ),
        [{ name: 'ddl_created_schema' }],
      );
    });

    it('should handle idempotent initialization', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);

      await SqlServerContextStore.open(
        await withSqlServerContextTables({
          queryable: dataSource,
          schema: 'idempotent_schema',
        }),
      );
      // A second host applies the declaration again over the existing objects.
      const store = await SqlServerContextStore.open(
        await withSqlServerContextTables({
          queryable: dataSource,
          schema: 'idempotent_schema',
        }),
      );
      const chat = await store.createChat({ id: 'c1', userId: 'u1' });
      assert.ok(chat);
    });

    it('creates a new schema while other stores create it at the same time', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);
      const schema = `open_${crypto.randomUUID().replaceAll('-', '_')}`;

      const results = await Promise.allSettled(
        Array.from({ length: 3 }, async () =>
          SqlServerContextStore.open(
            await withSqlServerContextTables({
              queryable: dataSource,
              schema,
            }),
          ),
        ),
      );
      const stores = results.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : [],
      );
      assert.deepStrictEqual(
        results.map((result) =>
          result.status === 'fulfilled' ? 'opened' : result.reason.message,
        ),
        ['opened', 'opened', 'opened'],
      );
      await stores[0].createChat({ id: 'chat-new', userId: 'user-1' });
      assert.strictEqual((await stores[2].getChat('chat-new'))?.id, 'chat-new');
    });

    it('lets the next store open after an apply fails on a caller-owned data source', async (t) => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);
      const schema = `open_${crypto.randomUUID().replaceAll('-', '_')}`;
      // Platform setup: a view where the declaration creates a table makes
      // the apply fail partway; no store operation can produce that state.
      await dataSource.query(`CREATE SCHEMA [${schema}]`, {});
      await dataSource.query(
        `CREATE VIEW [${schema}].[chats] AS SELECT 1 AS id`,
        {},
      );
      await assert.rejects(
        withSqlServerContextTables({ queryable: dataSource, schema }),
        /already an object named 'chats'/,
      );
      await dataSource.query(`DROP VIEW [${schema}].[chats]`, {});

      const store = await untilAborted(
        SqlServerContextStore.open(
          await withSqlServerContextTables({
            queryable: dataSource,
            schema,
          }),
        ),
        t.signal,
      );
      await store.createChat({ id: 'chat-after', userId: 'user-1' });
      assert.strictEqual((await store.getChat('chat-after'))?.id, 'chat-after');
    });
  });
});
