import { SqlServer } from '@zukhruf/testing/sqlserver';
import sql from 'mssql';
import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  ContextEngine,
  SqlServerContextStore,
  type SqlServerStoreOptions,
  sqlServerSession,
  user,
} from '@deepagents/context';

/** Applies the store's declaration, as a host does before it opens the store. */
async function withSqlServerContextTables(
  options: SqlServerStoreOptions,
): Promise<SqlServerStoreOptions> {
  const pool =
    options.pool instanceof sql.ConnectionPool
      ? options.pool
      : await new sql.ConnectionPool(options.pool).connect();
  try {
    await SqlServerContextStore.declaration(options.schema).apply(
      sqlServerSession(pool),
      { rows: 'keep' },
    );
  } finally {
    if (pool !== options.pool) await pool.close();
  }
  return options;
}

const testSqlServer = new SqlServer({ environment: process.env });

describe('Branching', () => {
  describe('Rewind (Forking)', () => {
    it('should update engine branch name after rewind', async () => {
      await using container = await testSqlServer.database();

      const store = await SqlServerContextStore.open(
        await withSqlServerContextTables({
          pool: container.connectionString,
        }),
      );
      try {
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
      } finally {
        await store.close();
      }
    });
  });
});
