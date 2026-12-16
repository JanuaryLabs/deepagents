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

describe('Full-Text Search', () => {
  describe('FTS Cleanup', () => {
    it('should not affect FTS entries of other chats', async () => {
      await using container = await testPostgres.database();

      const store = await PostgresContextStore.open(
        await withPostgresContextTables({
          pool: container.pool(),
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

      await store.deleteChat('fts-chat-1');

      const results = await store.searchMessages('fts-chat-2', 'apple');
      assert.strictEqual(results.length, 1);
    });
  });
});
