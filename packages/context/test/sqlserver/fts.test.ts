import { MssqlDataSource } from '@zukhruf/sql/mssql';
import { SqlServer } from '@zukhruf/testing/sqlserver';
import assert from 'node:assert';
import { describe, it } from 'node:test';

import { ContextEngine, user } from '@deepagents/context';
import {
  SqlServerContextStore,
  type SqlServerStoreOptions,
} from '@deepagents/context/sqlserver';

import { waitForFtsReady } from '../../src/testing/wait-for-fts-ready.fixture.ts';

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

const testSqlServer = new SqlServer({
  environment: process.env,
});

/**
 * SQL Server Full-Text Search tests.
 *
 * Note: SQL Server FTS uses CONTAINSTABLE which requires the FTS index
 * to be populated asynchronously. Each search waits with waitForFtsReady until the index holds every written row.
 */
describe('Full-Text Search', () => {
  describe('FTS Cleanup', () => {
    it('should not affect FTS entries of other chats', async (t) => {
      await using container = await testSqlServer.database();
      await using dataSource = new MssqlDataSource(container.config);

      const store = await SqlServerContextStore.open(
        await withSqlServerContextTables({
          queryable: dataSource,
        }),
      );
      const engine1 = new ContextEngine({
        store,
        chatId: 'fts-chat-1',
        userId: 'alice',
      });
      engine1.set(user('Apple banana cherry'));
      await engine1.save();

      const engine2 = new ContextEngine({
        store,
        chatId: 'fts-chat-2',
        userId: 'alice',
      });
      engine2.set(user('Apple dragonfruit elderberry'));
      await engine2.save();

      await waitForFtsReady(dataSource, t.signal);

      await store.deleteChat('fts-chat-1');

      const results = await store.searchMessages('fts-chat-2', 'apple');
      assert.strictEqual(results.length, 1);
    });
  });
});
