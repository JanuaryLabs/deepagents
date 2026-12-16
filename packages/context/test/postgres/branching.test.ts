import { NodePostgresQueryable } from '@zukhruf/sql/postgres';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  ContextEngine,
  PostgresContextStore,
  PostgresStoreDatabase,
  type PostgresStoreOptions,
  user,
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

describe('Branching', () => {
  describe('Rewind (Forking)', () => {
    it('should update engine branch name after rewind', async () => {
      await using container = await testPostgres.database();

      const store = await PostgresContextStore.open(
        await withPostgresContextTables({
          pool: container.pool(),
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
