import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { Sqlite } from '@zukhruf/testing/sqlite';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DeletedConversationStore } from '@deepagents/sessions';

const sqlite = new Sqlite();

test('a tombstone that is added inside a transaction of its database is gone when the transaction throws, and the table is made again', async () => {
  await using server = await sqlite.database();
  const database = new SqliteDatabase(server.connection);
  const store = new DeletedConversationStore(database);
  const writes: Promise<unknown>[] = [];

  assert.throws(
    () =>
      database.transaction(() => {
        writes.push(store.add('refused', 1));
        throw new Error('the host refused');
      }),
    /the host refused/,
  );

  await Promise.all(writes);
  assert.equal(await store.has('refused'), false);
});

test('the first write of the tombstones in a deferred transaction of the host waits for the write lock of another process', async () => {
  await using server = await sqlite.database();
  using connection = open(server.path);
  const store = new DeletedConversationStore(new SqliteDatabase(connection));
  await store.provision();
  await using lock = await sqlite.writeLock(server.path, 2_000);

  connection.exec('BEGIN');
  // The connection of the server has no busy timeout, so it sees the held lock.
  assert.throws(
    () => server.connection.exec('BEGIN IMMEDIATE'),
    /database is locked/,
  );
  await store.add('gone', 1);
  connection.exec('COMMIT');

  using reader = open(server.path);
  const committed = new DeletedConversationStore(new SqliteDatabase(reader));
  assert.equal(await committed.has('gone'), true);
});
