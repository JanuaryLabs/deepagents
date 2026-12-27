import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { Sqlite } from '@zukhruf/testing/sqlite';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { StreamStore } from '@deepagents/context';

// Not in host-transaction.integration.test.ts: the tests of one file run at the
// same time in one process, and a write that waits for a lock blocks it, so the
// lock of a second such test would end before its check.
const sqlite = new Sqlite();

test('the writes of a stream store inside a transaction of its database are gone when the transaction throws, and its tables are made again', async () => {
  await using server = await sqlite.database();
  const database = new SqliteDatabase(server.connection);
  const store = new StreamStore(database);
  const writes: Promise<unknown>[] = [];

  assert.throws(
    () =>
      database.transaction(() => {
        writes.push(
          store.register('turn-1'),
          store.appendChunks([
            {
              streamId: 'turn-1',
              seq: 0,
              data: { type: 'start' },
              createdAt: 1,
            },
          ]),
          store.updateStreamStatus('turn-1', 'running'),
        );
        throw new Error('the host refused');
      }),
    /the host refused/,
  );

  await Promise.all(writes);
  assert.equal(await store.getStream('turn-1'), undefined);
});

test('the first write of a stream store in a deferred transaction of the host waits for the write lock of another process', async () => {
  await using server = await sqlite.database();
  using connection = open(server.path);
  const store = new StreamStore(new SqliteDatabase(connection));
  await store.provision();
  await using lock = await sqlite.writeLock(server.path, 2_000);

  connection.exec('BEGIN');
  // The connection of the server has no busy timeout, so it sees the held lock.
  assert.throws(
    () => server.connection.exec('BEGIN IMMEDIATE'),
    /database is locked/,
  );
  await store.register('turn-1');
  connection.exec('COMMIT');

  using reader = open(server.path);
  const committed = new StreamStore(new SqliteDatabase(reader));
  assert.equal(await committed.getStreamStatus('turn-1'), 'queued');
});
