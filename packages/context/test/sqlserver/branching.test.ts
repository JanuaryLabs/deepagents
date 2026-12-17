import { SqlServerDataSource } from '@zukhruf/sql/sqlserver';
import { SqlServer } from '@zukhruf/testing/sqlserver';
import assert from 'node:assert';
import { describe, it } from 'node:test';

import { ContextEngine, user } from '@deepagents/context';
import {
  SqlServerContextStore,
  type SqlServerStoreOptions,
} from '@deepagents/context/sqlserver';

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

describe('Branching', () => {
  describe('Rewind (Forking)', () => {
    it('should update engine branch name after rewind', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);

      const store = await SqlServerContextStore.open(
        await withSqlServerContextTables({
          queryable: dataSource,
        }),
      );
      const engine = new ContextEngine({
        userId: 'test-user',
        store,
        chatId: 'test-rewind-5',
      });

      engine.set(
        user({
          id: 'rw5-msg-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Hello' }],
        }),
      );
      await engine.save();

      assert.strictEqual(engine.branch, 'main');

      await engine.rewind('rw5-msg-1');

      assert.ok(engine.branch.startsWith('main-v'));
    });
  });
});
