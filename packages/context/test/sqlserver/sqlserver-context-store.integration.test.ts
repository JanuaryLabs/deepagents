import { untilAborted } from '@zukhruf/async';
import { SqlServerDatabase } from '@zukhruf/database/sqlserver';
import { MssqlDataSource } from '@zukhruf/sql/mssql';
import { waitFor } from '@zukhruf/testing/async';
import { SqlServer } from '@zukhruf/testing/sqlserver';
import assert from 'node:assert';
import { describe, it } from 'node:test';

import { ContextStore } from '@deepagents/context';

import { waitForFtsReady } from '../../src/testing/wait-for-fts-ready.fixture.ts';

const AT = Date.UTC(2026, 0, 1);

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
      await using dataSource = new MssqlDataSource(container.config);
      const database = new SqlServerDatabase(dataSource, { schema: 'dbo' });

      const first = new ContextStore(database);
      const second = new ContextStore(database);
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

  describe('Signal', () => {
    it('ends a verb that waits for a lock, and the server keeps no request of it', async (t) => {
      await using container = await testSqlServer.database();
      await using dataSource = new MssqlDataSource(container.config);
      await using others = new MssqlDataSource(container.config);
      const store = new ContextStore(
        new SqlServerDatabase(dataSource, { schema: 'dbo' }),
      );
      await store.createChat({ id: 'chat-1', userId: 'user-1' });

      await others.transaction(async (holder) => {
        const [{ session }] = await holder.query(
          `SELECT @@SPID AS session FROM [dbo].[chats] WITH (UPDLOCK, HOLDLOCK)
            WHERE id = 'chat-1'`,
          {},
        );
        // On another connection of the pool than the holder's.
        const waiting = async () => {
          const requests = await others.query(
            `SELECT session_id FROM sys.dm_exec_requests
              WHERE blocking_session_id = ${String(session)}`,
            {},
          );
          return requests.length;
        };
        const controller = new AbortController();
        const update = store.updateChat('chat-1', () => ({ title: 'late' }), {
          signal: controller.signal,
        });
        await waitFor(async () => assert.strictEqual(await waiting(), 1), {
          signal: t.signal,
        });
        const reason = new Error('the caller went away');
        controller.abort(reason);

        await assert.rejects(untilAborted(update, t.signal), reason);
        await waitFor(async () => assert.strictEqual(await waiting(), 0), {
          signal: t.signal,
        });
      });

      assert.strictEqual((await store.getChat('chat-1'))?.title, undefined);
    });
  });

  // ==========================================================================
  // Search Operations (CONTAINSTABLE)
  // ==========================================================================

  describe('Search Operations', () => {
    it('should return ranked results', async (t) => {
      await using container = await testSqlServer.database();
      await using dataSource = new MssqlDataSource(container.config);

      const store = new ContextStore(
        new SqlServerDatabase(dataSource, { schema: 'dbo' }),
      );
      await store.createChat({ id: 'chat-rank', userId: 'user-1' });

      await store.addMessage({
        id: 'rank-msg-1',
        chatId: 'chat-rank',
        parentId: null,
        name: 'user',
        data: 'I need to change my settings',
        createdAt: AT,
      });

      await store.addMessage({
        id: 'rank-msg-2',
        chatId: 'chat-rank',
        parentId: 'rank-msg-1',
        name: 'assistant',
        data: 'Settings settings settings are important',
        createdAt: AT + 1,
      });

      await waitForFtsReady(dataSource, t.signal);

      const results = await store.searchMessages('chat-rank', 'settings');

      assert.ok(results.length > 0);

      // Results should have a rank
      assert.ok(results.every((r) => typeof r.rank === 'number'));
    });

    it('should return snippets', async (t) => {
      await using container = await testSqlServer.database();
      await using dataSource = new MssqlDataSource(container.config);

      const store = new ContextStore(
        new SqlServerDatabase(dataSource, { schema: 'dbo' }),
      );
      await store.createChat({ id: 'chat-snippet', userId: 'user-1' });

      await store.addMessage({
        id: 'snippet-msg-1',
        chatId: 'chat-snippet',
        parentId: null,
        name: 'user',
        data: 'How do I configure my settings?',
        createdAt: AT,
      });

      await waitForFtsReady(dataSource, t.signal);

      const results = await store.searchMessages('chat-snippet', 'configure');

      assert.ok(results.length > 0);
      assert.notStrictEqual(results[0].snippet ?? '', '');
    });
  });

  // ==========================================================================
  // Data Source Sharing
  // ==========================================================================

  describe('Data Source Sharing', () => {
    it('should allow two store instances to share the same data source', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new MssqlDataSource(container.config);
      const database = new SqlServerDatabase(dataSource, { schema: 'dbo' });

      const store1 = new ContextStore(database);
      const store2 = new ContextStore(database);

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
      await using dataSource = new MssqlDataSource(container.config);

      const store = new ContextStore(
        new SqlServerDatabase(dataSource, { schema: 'custom_schema' }),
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
      await using dataSource = new MssqlDataSource(container.config);

      const storeA = new ContextStore(
        new SqlServerDatabase(dataSource, { schema: 'schema_a' }),
      );
      const storeB = new ContextStore(
        new SqlServerDatabase(dataSource, { schema: 'schema_b' }),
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
      await using dataSource = new MssqlDataSource(container.config);

      await new ContextStore(
        new SqlServerDatabase(dataSource, { schema: 'ddl_created_schema' }),
      ).provision();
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
      await using dataSource = new MssqlDataSource(container.config);
      const schema = 'idempotent_schema';

      await new ContextStore(
        new SqlServerDatabase(dataSource, { schema }),
      ).provision();
      // A second host provisions again over the existing objects.
      const store = new ContextStore(
        new SqlServerDatabase(dataSource, { schema }),
      );
      const chat = await store.createChat({ id: 'c1', userId: 'u1' });
      assert.strictEqual(chat.id, 'c1');
    });

    it('creates a new schema while other stores create it at the same time', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new MssqlDataSource(container.config);
      const schema = `open_${crypto.randomUUID().replaceAll('-', '_')}`;

      const results = await Promise.allSettled(
        Array.from({ length: 3 }, async () => {
          const store = new ContextStore(
            new SqlServerDatabase(dataSource, { schema }),
          );
          await store.provision();
          return store;
        }),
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

    it('provisions again after a provision failed', async (t) => {
      await using container = await testSqlServer.database();
      await using dataSource = new MssqlDataSource(container.config);
      const schema = `open_${crypto.randomUUID().replaceAll('-', '_')}`;
      // Platform setup: a view where the declaration creates a table makes
      // the provision fail partway; no store operation can produce that state.
      await dataSource.query(`CREATE SCHEMA [${schema}]`, {});
      await dataSource.query(
        `CREATE VIEW [${schema}].[chats] AS SELECT 1 AS id`,
        {},
      );
      const store = new ContextStore(
        new SqlServerDatabase(dataSource, { schema }),
      );
      await assert.rejects(
        store.getChat('chat-after'),
        /already an object named 'chats'/,
      );
      await dataSource.query(`DROP VIEW [${schema}].[chats]`, {});

      await untilAborted(
        store.createChat({ id: 'chat-after', userId: 'user-1' }),
        t.signal,
      );
      assert.strictEqual((await store.getChat('chat-after'))?.id, 'chat-after');
    });
  });
});
