import { describe, it } from '@zukhruf/parameterized-test';
import { Sqlite } from '@zukhruf/testing/sqlite';
import assert from 'node:assert';
import type { DatabaseSync } from 'node:sqlite';

import {
  ContextEngine,
  SearchQuerySyntaxError,
  SqliteContextStore,
  reminder,
  user,
} from '@deepagents/context';

/** Applies the context store's declarations, as a host does before it opens the store. */
function withContextTables(db: DatabaseSync): DatabaseSync {
  SqliteContextStore.declaration.apply(db, { rows: 'keep' });
  SqliteContextStore.searchDeclaration.apply(db, { rows: 'replace' });
  return db;
}

const sqlite = new Sqlite();

describe('Full-Text Search', () => {
  describe('Search Query Syntax', () => {
    void it.each(
      [
        ['well-known', 'no such column: known'],
        ['fix: now', 'no such column: fix'],
      ] as const,
      ([query, cause]) =>
        it(`throws SearchQuerySyntaxError with SQLite's error as the cause when the query ${query} is not valid FTS5 syntax`, async () => {
          await using database = await sqlite.database();
          const store = new SqliteContextStore(
            withContextTables(database.connection),
          );
          const engine = new ContextEngine({
            store,
            chatId: 'syntax-chat',
            userId: 'alice',
          });
          engine.set(user('A well-known fix: now'));
          await engine.save();

          const error = await store.searchMessages('syntax-chat', query).then(
            () => assert.fail(`expected ${query} to be rejected`),
            (rejection: unknown) => rejection,
          );
          assert.ok(error instanceof SearchQuerySyntaxError);
          assert.match(error.message, /not valid FTS5 syntax.*"well-known"/);
          assert.ok(Error.isError(error.cause));
          assert.strictEqual(error.cause.message, cause);
          assert.ok('errcode' in error.cause);
          assert.strictEqual(error.cause.errcode, 1);
        }),
    );

    void it.each(
      [
        ['*', 'unknown special query: '],
        ['NEAR(hello world, x)', 'expected integer, got "x"'],
      ] as const,
      ([query, cause]) =>
        it(`throws SearchQuerySyntaxError with SQLite's error as the cause for the query ${query}, an unknown special query or a NEAR distance that is not an integer`, async () => {
          await using database = await sqlite.database();
          const store = new SqliteContextStore(
            withContextTables(database.connection),
          );
          const engine = new ContextEngine({
            store,
            chatId: 'syntax-chat',
            userId: 'alice',
          });
          engine.set(user('hello world'));
          await engine.save();

          const error = await store.searchMessages('syntax-chat', query).then(
            () => assert.fail(`expected ${query} to be rejected`),
            (rejection: unknown) => rejection,
          );
          assert.ok(error instanceof SearchQuerySyntaxError);
          assert.ok(Error.isError(error.cause));
          assert.strictEqual(error.cause.message, cause);
          assert.ok('errcode' in error.cause);
          assert.strictEqual(error.cause.errcode, 1);
        }),
    );

    it("keeps SQLite's own error when a search fails for a reason other than the query", async () => {
      await using database = await sqlite.database();
      const store = new SqliteContextStore(
        withContextTables(database.connection),
      );
      const engine = new ContextEngine({
        store,
        chatId: 'syntax-chat',
        userId: 'alice',
      });
      engine.set(user('hello world'));
      await engine.save();

      const error = await store
        .searchMessages('syntax-chat', 'hello', { limit: 1.5 })
        .then(
          () => assert.fail('expected a limit of 1.5 to be rejected'),
          (rejection: unknown) => rejection,
        );

      assert.ok(!(error instanceof SearchQuerySyntaxError));
      assert.ok(Error.isError(error));
      assert.strictEqual(error.message, 'datatype mismatch');
      assert.ok('errcode' in error);
      assert.strictEqual(error.errcode, 20);
    });

    it('finds messages with a quoted phrase and with an AND query', async () => {
      await using database = await sqlite.database();
      const store = new SqliteContextStore(
        withContextTables(database.connection),
      );
      const engine = new ContextEngine({
        store,
        chatId: 'syntax-chat',
        userId: 'alice',
      });
      engine.set(user('A well-known way to learn programming'));
      await engine.save();

      const phrase = await store.searchMessages('syntax-chat', '"well-known"');
      const and = await store.searchMessages(
        'syntax-chat',
        'learn AND programming',
      );

      assert.strictEqual(phrase.length, 1);
      assert.strictEqual(and.length, 1);
    });
  });

  describe('FTS Cleanup', () => {
    it('should not affect FTS entries of other chats', async () => {
      await using database = await sqlite.database();
      const store = new SqliteContextStore(
        withContextTables(database.connection),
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
      assert.ok(results[0].snippet?.includes('dragonfruit'));
    });
  });

  describe('FTS Index Updates', () => {
    it('should update FTS index on upsert', async () => {
      await using database = await sqlite.database();
      const store = new SqliteContextStore(
        withContextTables(database.connection),
      );
      await store.upsertChat({ id: 'chat-1', userId: 'user-1' });

      await store.addMessage({
        id: 'msg-1',
        chatId: 'chat-1',
        parentId: null,
        name: 'user',
        type: 'message',
        data: 'original searchable content',
        createdAt: 1000,
      });

      let results = await store.searchMessages('chat-1', 'original');
      assert.strictEqual(results.length, 1);

      await store.addMessage({
        id: 'msg-1',
        chatId: 'chat-1',
        parentId: null,
        name: 'user',
        type: 'message',
        data: 'updated searchable content',
        createdAt: 1000,
      });

      results = await store.searchMessages('chat-1', 'original');
      assert.strictEqual(results.length, 0);

      results = await store.searchMessages('chat-1', 'updated');
      assert.strictEqual(results.length, 1);
    });
  });

  describe('Reminder Searchability', () => {
    it('indexes reminder text in FTS', async () => {
      await using database = await sqlite.database();
      const store = new SqliteContextStore(
        withContextTables(database.connection),
      );
      const engine = new ContextEngine({
        store,
        chatId: 'fts-reminder-chat',
        userId: 'alice',
      });

      engine.set(
        reminder('remindersearchabletoken92743'),
        user('User visible message'),
      );
      await engine.save();

      const results = await store.searchMessages(
        'fts-reminder-chat',
        'remindersearchabletoken92743',
      );
      assert.strictEqual(results.length, 1);
    });
  });
});
