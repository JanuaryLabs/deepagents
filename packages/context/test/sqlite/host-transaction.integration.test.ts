import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { Sqlite } from '@zukhruf/testing/sqlite';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ContextStore } from '@deepagents/context';

const sqlite = new Sqlite();

const message = {
  id: 'message-1',
  chatId: 'chat-1',
  parentId: null,
  name: 'user',
  data: 'harbour',
  createdAt: 1,
};

test('the writes of a store inside a transaction of its database are gone when the transaction throws', async () => {
  await using server = await sqlite.database();
  const database = new SqliteDatabase(server.connection);
  const store = new ContextStore(database);
  await store.provision();
  const writes: Promise<unknown>[] = [];

  assert.throws(
    () =>
      database.transaction(() => {
        writes.push(
          store.createChat({ id: 'chat-1', userId: 'user-1' }),
          store.addMessages([message]),
        );
        throw new Error('the host refused');
      }),
    /the host refused/,
  );

  await Promise.all(writes);
  assert.deepEqual(
    {
      chat: await store.getChat('chat-1'),
      message: await store.getMessage('message-1'),
    },
    { chat: undefined, message: undefined },
  );
});

test('a store whose first verb ran in a transaction that rolled back makes its tables again', async () => {
  await using server = await sqlite.database();
  const database = new SqliteDatabase(server.connection);
  const store = new ContextStore(database);
  const writes: Promise<unknown>[] = [];
  assert.throws(
    () =>
      database.transaction(() => {
        writes.push(store.createChat({ id: 'chat-1', userId: 'user-1' }));
        throw new Error('the host refused');
      }),
    /the host refused/,
  );
  await Promise.all(writes);

  await store.createChat({ id: 'chat-1', userId: 'user-1' });
  await store.addMessages([message]);

  assert.deepEqual(
    (await store.searchMessages('chat-1', 'harbour')).map(
      (hit) => hit.message.id,
    ),
    ['message-1'],
  );
});

test('the first write of a deferred transaction of the host waits for the write lock of another process', async () => {
  await using server = await sqlite.database();
  using connection = open(server.path);
  const store = new ContextStore(new SqliteDatabase(connection));
  await store.provision();
  await using lock = await sqlite.writeLock(server.path, 2_000);

  connection.exec('BEGIN');
  // The connection of the server has no busy timeout, so it sees the held lock.
  assert.throws(
    () => server.connection.exec('BEGIN IMMEDIATE'),
    /database is locked/,
  );
  await store.createChat({ id: 'chat-1', userId: 'user-1' });
  connection.exec('COMMIT');

  using reader = open(server.path);
  const committed = new ContextStore(new SqliteDatabase(reader));
  assert.equal((await committed.getChat('chat-1'))?.userId, 'user-1');
});
