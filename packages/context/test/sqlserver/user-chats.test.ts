import { SqlServerDatabase } from '@zukhruf/database/sqlserver';
import { describe, it } from '@zukhruf/parameterized-test';
import { MssqlDataSource } from '@zukhruf/sql/mssql';
import { waitFor } from '@zukhruf/testing/async';
import { SqlServer } from '@zukhruf/testing/sqlserver';
import assert from 'node:assert';

import {
  ContextEngine,
  ContextStore,
  XmlRenderer,
  assistantText,
  user,
} from '@deepagents/context';

import { buildSandbox } from '../../src/testing/build-sandbox.fixture.ts';
import { waitForFtsReady } from '../../src/testing/wait-for-fts-ready.fixture.ts';

const testSqlServer = new SqlServer({ environment: process.env });

const renderer = new XmlRenderer();

describe('User Chat Management', () => {
  describe('Listing Chats by User', () => {
    it('should list only chats belonging to specific user', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new MssqlDataSource(container.config);

      const store = new ContextStore(
        new SqlServerDatabase(dataSource, { schema: 'dbo' }),
      );
      const aliceChat1 = new ContextEngine({
        store,
        chatId: 'alice-list-1',
        userId: 'alice-list',
      });
      await aliceChat1.resolve({
        renderer,
        sandbox: await buildSandbox(),
      });

      const aliceChat2 = new ContextEngine({
        store,
        chatId: 'alice-list-2',
        userId: 'alice-list',
      });
      await aliceChat2.resolve({
        renderer,
        sandbox: await buildSandbox(),
      });

      const bobChat = new ContextEngine({
        store,
        chatId: 'bob-list-1',
        userId: 'bob-list',
      });
      await bobChat.resolve({
        renderer,
        sandbox: await buildSandbox(),
      });

      const aliceChats = await store.listChats({ userId: 'alice-list' });
      assert.strictEqual(aliceChats.length, 2);
      assert.ok(aliceChats.every((c) => c.userId === 'alice-list'));

      const bobChats = await store.listChats({ userId: 'bob-list' });
      assert.strictEqual(bobChats.length, 1);
      assert.strictEqual(bobChats[0].userId, 'bob-list');
    });

    it('should return empty array for user with no chats', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new MssqlDataSource(container.config);

      const store = new ContextStore(
        new SqlServerDatabase(dataSource, { schema: 'dbo' }),
      );
      const noChats = await store.listChats({
        userId: 'nonexistent-user-xyz',
      });
      assert.strictEqual(noChats.length, 0);
    });
  });

  describe('Multi-User Conversations', () => {
    it('should isolate conversation history per user', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new MssqlDataSource(container.config);

      const store = new ContextStore(
        new SqlServerDatabase(dataSource, { schema: 'dbo' }),
      );
      const aliceEngine = new ContextEngine({
        store,
        chatId: 'alice-iso-private',
        userId: 'alice-iso',
      });

      aliceEngine.set(user('Hello, this is Alice'));
      aliceEngine.set(assistantText('Hi Alice!'));
      await aliceEngine.save();

      const bobEngine = new ContextEngine({
        store,
        chatId: 'bob-iso-private',
        userId: 'bob-iso',
      });
      bobEngine.set(user('Hey, Bob here'));
      bobEngine.set(assistantText('Hello Bob!'));
      await bobEngine.save();

      const aliceChats = await store.listChats({ userId: 'alice-iso' });
      assert.strictEqual(aliceChats.length, 1);
      assert.strictEqual(aliceChats[0].messageCount, 2);

      const bobChats = await store.listChats({ userId: 'bob-iso' });
      assert.strictEqual(bobChats.length, 1);
      assert.strictEqual(bobChats[0].messageCount, 2);
    });

    it('should include userId in ChatInfo when listing', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new MssqlDataSource(container.config);

      const store = new ContextStore(
        new SqlServerDatabase(dataSource, { schema: 'dbo' }),
      );
      await new ContextEngine({
        store,
        chatId: 'chatinfo-test',
        userId: 'user-abc-info',
      }).resolve({ renderer, sandbox: await buildSandbox() });

      const chats = await store.listChats({ userId: 'user-abc-info' });
      assert.strictEqual(chats[0].userId, 'user-abc-info');
    });
  });

  describe('Security & Data Integrity', () => {
    void it.each(
      [
        { userId: 'user@example.com' },
        { userId: 'user-with-dashes' },
        { userId: 'user_with_underscores' },
        { userId: 'user.with.dots' },
        { userId: 'uuid-550e8400-e29b-41d4-a716-446655440000' },
      ],
      ({ userId }) =>
        it(`should handle userId ${userId}`, async () => {
          await using container = await testSqlServer.database();
          await using dataSource = new MssqlDataSource(container.config);

          const store = new ContextStore(
            new SqlServerDatabase(dataSource, { schema: 'dbo' }),
          );

          await store.upsertChat({ id: `special-chat-${userId}`, userId });
          const chats = await store.listChats({ userId });
          assert.strictEqual(chats.length, 1);
          assert.strictEqual(chats[0].userId, userId);
        }),
    );

    void it.each(
      [
        { userId: '用户123' },
        { userId: 'пользователь' },
        { userId: 'المستخدم' },
      ],
      ({ userId }) =>
        it(`should handle userId ${userId}`, async () => {
          await using container = await testSqlServer.database();
          await using dataSource = new MssqlDataSource(container.config);

          const store = new ContextStore(
            new SqlServerDatabase(dataSource, { schema: 'dbo' }),
          );

          await store.upsertChat({ id: `unicode-chat-${userId}`, userId });
          const chats = await store.listChats({ userId });
          assert.strictEqual(chats.length, 1);
          assert.strictEqual(chats[0].userId, userId);
        }),
    );
  });

  describe('Edge Cases', () => {
    it('should handle very long userId strings', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new MssqlDataSource(container.config);

      const store = new ContextStore(
        new SqlServerDatabase(dataSource, { schema: 'dbo' }),
      );
      const longUserId = 'u'.repeat(200);

      await store.upsertChat({ id: 'long-user-chat', userId: longUserId });

      const chats = await store.listChats({ userId: longUserId });
      assert.strictEqual(chats.length, 1);
      assert.strictEqual(chats[0].userId, longUserId);
    });

    it('should handle pagination correctly with userId filter', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new MssqlDataSource(container.config);

      const store = new ContextStore(
        new SqlServerDatabase(dataSource, { schema: 'dbo' }),
      );
      for (let i = 0; i < 10; i++) {
        await store.upsertChat({
          id: `page-alice-${i}`,
          userId: 'page-alice',
        });
      }
      for (let i = 0; i < 5; i++) {
        await store.upsertChat({ id: `page-bob-${i}`, userId: 'page-bob' });
      }

      const page1 = await store.listChats({
        userId: 'page-alice',
        limit: 3,
        offset: 0,
      });
      const page2 = await store.listChats({
        userId: 'page-alice',
        limit: 3,
        offset: 3,
      });
      const page3 = await store.listChats({
        userId: 'page-alice',
        limit: 3,
        offset: 6,
      });
      const page4 = await store.listChats({
        userId: 'page-alice',
        limit: 3,
        offset: 9,
      });

      assert.strictEqual(page1.length, 3);
      assert.strictEqual(page2.length, 3);
      assert.strictEqual(page3.length, 3);
      assert.strictEqual(page4.length, 1);

      const allPages = [...page1, ...page2, ...page3, ...page4];
      assert.strictEqual(allPages.length, 10);
      assert.ok(allPages.every((c) => c.userId === 'page-alice'));
    });
  });

  describe('Concurrent Operations', () => {
    const users = [
      'conc-user-a',
      'conc-user-b',
      'conc-user-c',
      'conc-user-d',
      'conc-user-e',
    ];

    void it.each(users, (userId) =>
      it(`should give ${userId} its own 5 chats when chats for different users are created concurrently`, async () => {
        await using container = await testSqlServer.database();
        await using dataSource = new MssqlDataSource(container.config);

        const store = new ContextStore(
          new SqlServerDatabase(dataSource, { schema: 'dbo' }),
        );
        const createPromises = users.flatMap((owner, userIndex) =>
          Array.from({ length: 5 }, (_, i) =>
            store.upsertChat({
              id: `multi-conc-${owner}-${i}`,
              userId: owner,
              title: `Chat ${userIndex}-${i}`,
            }),
          ),
        );

        await Promise.all(createPromises);

        const userChats = await store.listChats({ userId });
        assert.strictEqual(
          userChats.length,
          5,
          `User ${userId} should have 5 chats`,
        );
        assert.ok(userChats.every((c) => c.userId === userId));
      }),
    );
  });
});

describe('Message Upsert', () => {
  it('should update FTS index on upsert', async (t) => {
    await using container = await testSqlServer.database();
    await using dataSource = new MssqlDataSource(container.config);

    const store = new ContextStore(
      new SqlServerDatabase(dataSource, { schema: 'dbo' }),
    );
    await store.upsertChat({ id: 'upsert-fts-chat', userId: 'user-1' });

    await store.addMessage({
      id: 'upsert-fts-msg',
      chatId: 'upsert-fts-chat',
      parentId: null,
      name: 'user',
      type: 'message',
      data: 'original searchable content',
      createdAt: 1000,
    });

    await waitForFtsReady(dataSource, t.signal);

    let results = await store.searchMessages('upsert-fts-chat', 'original');
    assert.strictEqual(results.length, 1);

    await store.addMessage({
      id: 'upsert-fts-msg',
      chatId: 'upsert-fts-chat',
      parentId: null,
      name: 'user',
      type: 'message',
      data: 'updated searchable content',
      createdAt: 1000,
    });

    // SQL Server updates its full-text index asynchronously.
    await waitFor(
      async () => {
        results = await store.searchMessages('upsert-fts-chat', 'original');
        assert.strictEqual(results.length, 0);

        results = await store.searchMessages('upsert-fts-chat', 'updated');
        assert.strictEqual(results.length, 1);
      },
      { signal: t.signal, interval: 100 },
    );
  });
});
