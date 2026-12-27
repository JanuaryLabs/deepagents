import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { Sqlite } from '@zukhruf/testing/sqlite';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AdmittedMessageStore } from '@deepagents/agent';

const sqlite = new Sqlite();

test('a digest that is recorded inside a transaction of its database is gone when the transaction throws, and the table is made again', async () => {
  await using server = await sqlite.database();
  const database = new SqliteDatabase(server.connection);
  const store = new AdmittedMessageStore(database);
  const writes: Promise<unknown>[] = [];

  assert.throws(
    () =>
      database.transaction(() => {
        writes.push(store.record('refused', 'chat-1', 'digest-refused'));
        throw new Error('the host refused');
      }),
    /the host refused/,
  );

  await Promise.all(writes);
  assert.equal(await store.digestOf('refused'), undefined);
});

test('the first write of the digests in a deferred transaction of the host waits for the write lock of another process', async () => {
  await using server = await sqlite.database();
  using connection = open(server.path);
  const store = new AdmittedMessageStore(new SqliteDatabase(connection));
  await store.provision();
  await using lock = await sqlite.writeLock(server.path, 2_000);

  connection.exec('BEGIN');
  // The connection of the server has no busy timeout, so it sees the held lock.
  assert.throws(
    () => server.connection.exec('BEGIN IMMEDIATE'),
    /database is locked/,
  );
  await store.record('first', 'chat-1', 'digest-first');
  connection.exec('COMMIT');

  using reader = open(server.path);
  const committed = new AdmittedMessageStore(new SqliteDatabase(reader));
  assert.equal(await committed.digestOf('first'), 'digest-first');
});
