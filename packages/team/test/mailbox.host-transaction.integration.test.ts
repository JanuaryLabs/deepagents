import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { Sqlite } from '@zukhruf/testing/sqlite';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MailboxStore, createInterAgentCommunication } from '@deepagents/team';

const sqlite = new Sqlite();

const root = { chatId: 'root', userId: 'user-1' };
const researcher = { chatId: 'researcher', userId: 'user-1' };

function mail(content: string) {
  return createInterAgentCommunication({
    author: root,
    recipient: researcher,
    content,
  });
}

test('the writes of a mailbox inside a transaction of its database are gone when the transaction throws, and its tables are made again', async () => {
  await using server = await sqlite.database();
  const database = new SqliteDatabase(server.connection);
  const store = new MailboxStore(database);
  const writes: Promise<unknown>[] = [];

  assert.throws(
    () =>
      database.transaction(() => {
        writes.push(
          store.enqueue(mail('refused')),
          store.beginTurn(researcher, 'refused-turn'),
        );
        throw new Error('the host refused');
      }),
    /the host refused/,
  );

  await Promise.all(writes);
  assert.deepEqual(
    {
      pending: await store.hasPending(researcher),
      next: await store.enqueue(mail('next')),
    },
    { pending: false, next: { recipientActive: false } },
  );
});

test('the first write of a mailbox in a deferred transaction of the host waits for the write lock of another process', async () => {
  await using server = await sqlite.database();
  using connection = open(server.path);
  const store = new MailboxStore(new SqliteDatabase(connection));
  await store.provision();
  await using lock = await sqlite.writeLock(server.path, 2_000);

  connection.exec('BEGIN');
  // The connection of the server has no busy timeout, so it sees the held lock.
  assert.throws(
    () => server.connection.exec('BEGIN IMMEDIATE'),
    /database is locked/,
  );
  await store.enqueue(mail('committed'));
  connection.exec('COMMIT');

  using reader = open(server.path);
  const committed = new MailboxStore(new SqliteDatabase(reader));
  assert.deepEqual(
    (await committed.drain(researcher)).map(({ content }) => content),
    ['committed'],
  );
});
