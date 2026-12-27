import {
  PostgresDatabase,
  PostgresDatabaseTransaction,
} from '@zukhruf/database/postgres';
import { test } from '@zukhruf/parameterized-test';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import {
  PostgresForeignKeyConstraintViolationError,
  PostgresTransactionAlreadyClosedError,
} from '@zukhruf/sql/postgres';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';

import {
  ChatNotFoundError,
  ContextStore,
  StreamStore,
} from '@deepagents/context';

function databaseOver(pool: Pool): PostgresDatabase {
  return new PostgresDatabase(new NodePostgresQueryable(pool), {
    schema: 'public',
  });
}

/** @zukhruf/sql refuses a call beside a running inner transaction. */
const OVERLAP = {
  name: 'TypeError',
  message:
    'An inner transaction of the transaction runs: wait for its end, or run the call on the transaction that its work gets.',
};

const testPostgres = new Postgres({ environment: process.env });

const stream = (id: string) => ({
  id,
  status: 'queued' as const,
  createdAt: 1,
  startedAt: null,
  finishedAt: null,
  cancelRequestedAt: null,
  error: null,
});

test('writes through bound stores are gone when the transaction throws', async () => {
  await using database = await testPostgres.database();
  const pool = database.pool();
  const storeDatabase = new PostgresDatabase(new NodePostgresQueryable(pool), {
    schema: 'public',
  });
  const store = new ContextStore(storeDatabase);
  await store.provision();
  const streams = new StreamStore(storeDatabase);
  await streams.provision();

  await assert.rejects(
    databaseOver(pool).transaction(async (tx) => {
      await store.bind(tx).createChat({ id: 'chat-1', userId: 'user-1' });
      await streams.bind(tx).createStream(stream('stream-1'));
      await streams.bind(tx).appendChunks([
        {
          streamId: 'stream-1',
          seq: 0,
          data: { type: 'text-delta', id: 't', delta: 'hi' },
          createdAt: 2,
        },
      ]);
      throw new Error('admission refused');
    }),
    /admission refused/,
  );

  assert.deepStrictEqual(
    {
      chat: await store.getChat('chat-1'),
      stream: await streams.getStream('stream-1'),
      chunks: await streams.getChunks('stream-1'),
    },
    { chat: undefined, stream: undefined, chunks: [] },
  );
});

test('writes through bound stores are visible once the transaction commits', async () => {
  await using database = await testPostgres.database();
  const pool = database.pool();
  const storeDatabase = new PostgresDatabase(new NodePostgresQueryable(pool), {
    schema: 'public',
  });
  const store = new ContextStore(storeDatabase);
  await store.provision();
  const streams = new StreamStore(storeDatabase);
  await streams.provision();

  const update = await databaseOver(pool).transaction(async (tx) => {
    await store.bind(tx).createChat({ id: 'chat-1', userId: 'user-1' });
    await streams.bind(tx).createStream(stream('stream-1'));
    return streams
      .bind(tx)
      .updateStream('stream-1', () => ({ status: 'running', startedAt: 3 }));
  });

  const otherConnection = database.pool();
  const storeDatabase2 = new PostgresDatabase(
    new NodePostgresQueryable(otherConnection),
    { schema: 'public' },
  );
  const reader = new ContextStore(storeDatabase2);
  const streamReader = new StreamStore(storeDatabase2);
  const running = { ...stream('stream-1'), status: 'running', startedAt: 3 };
  assert.deepStrictEqual(
    {
      update,
      chatUser: (await reader.getChat('chat-1'))?.userId,
      branch: (await reader.getActiveBranch('chat-1'))?.name,
      stream: await streamReader.getStream('stream-1'),
    },
    {
      update: { stream: running, updated: true },
      chatUser: 'user-1',
      branch: 'main',
      stream: running,
    },
  );
});

test("stores bound to a transaction of a database on another schema write in the stores' own schema, and commit and roll back with the transaction", async () => {
  await using server = await testPostgres.database();
  const queryable = new NodePostgresQueryable(server.pool());
  const one = new PostgresDatabase(queryable, { schema: 'one' });
  const chats = new ContextStore(one);
  const streams = new StreamStore(one);
  await chats.provision();
  await streams.provision();
  const two = new PostgresDatabase(queryable, { schema: 'two' });
  // The same tables, so that a write to the wrong schema would succeed.
  const otherChats = new ContextStore(two);
  const otherStreams = new StreamStore(two);
  await otherChats.provision();
  await otherStreams.provision();

  await assert.rejects(
    two.transaction(async (tx) => {
      await chats.bind(tx).createChat({ id: 'refused', userId: 'user-1' });
      await streams.bind(tx).createStream(stream('refused'));
      throw new Error('admission refused');
    }),
    /admission refused/,
  );
  await two.transaction(async (tx) => {
    await chats.bind(tx).createChat({ id: 'admitted', userId: 'user-1' });
    await streams.bind(tx).createStream(stream('admitted'));
  });

  assert.deepStrictEqual(
    {
      one: {
        chats: (await chats.listChats()).map(({ id }) => id),
        streams: await streams.listStreamIds(),
      },
      two: {
        chats: (await otherChats.listChats()).map(({ id }) => id),
        streams: await otherStreams.listStreamIds(),
      },
    },
    {
      one: { chats: ['admitted'], streams: ['admitted'] },
      two: { chats: [], streams: [] },
    },
  );
});

test('a transaction whose work swallows a failed statement rejects with that failure and stores nothing', async () => {
  await using server = await testPostgres.database();
  const pool = server.pool();
  const store = new ContextStore(
    new PostgresDatabase(new NodePostgresQueryable(pool), { schema: 'public' }),
  );
  await store.provision();
  const database = databaseOver(pool);

  const missing = /relation "no_such_table" does not exist/;
  await assert.rejects(
    database.transaction(async (tx) => {
      await store.bind(tx).createChat({ id: 'chat-1', userId: 'user-1' });
      await assert.rejects(
        tx.queryable.query('SELECT * FROM no_such_table', []),
        missing,
      );
    }),
    missing,
  );

  assert.equal(await store.getChat('chat-1'), undefined);
});

test('a bound store method whose statement fails ends the whole transaction, also when the work swallows the failure', async () => {
  await using database = await testPostgres.database();
  const pool = database.pool();
  const store = new ContextStore(
    new PostgresDatabase(new NodePostgresQueryable(pool), { schema: 'public' }),
  );
  await store.provision();

  await assert.rejects(
    databaseOver(pool).transaction(async (tx) => {
      const bound = store.bind(tx);
      await bound.createChat({ id: 'chat-1', userId: 'user-1' });
      await assert.rejects(
        bound.createChat({ id: 'chat-1', userId: 'user-1' }),
        /duplicate key/,
      );
    }),
    /duplicate key/,
  );

  assert.equal(await store.getChat('chat-1'), undefined);
});

test('a bound store method that throws with no failed statement leaves the transaction open', async () => {
  await using database = await testPostgres.database();
  const pool = database.pool();
  const storeDatabase = new PostgresDatabase(new NodePostgresQueryable(pool), {
    schema: 'public',
  });
  const store = new ContextStore(storeDatabase);
  await store.provision();
  const streams = new StreamStore(storeDatabase);
  await streams.provision();

  await databaseOver(pool).transaction(async (tx) => {
    const bound = store.bind(tx);
    await bound.createChat({ id: 'chat-1', userId: 'user-1' });
    await assert.rejects(
      bound.updateChat('chat-1', () => {
        throw new Error('updater refused');
      }),
      /updater refused/,
    );
    await streams.bind(tx).createStream(stream('stream-1'));
  });

  assert.deepStrictEqual(
    {
      chatUser: (await store.getChat('chat-1'))?.userId,
      stream: (await streams.getStream('stream-1'))?.id,
    },
    { chatUser: 'user-1', stream: 'stream-1' },
  );
});

test('an inner transaction joins the outer one, which keeps its writes when the work swallows its throw', async () => {
  await using server = await testPostgres.database();
  const pool = server.pool();
  const store = new ContextStore(
    new PostgresDatabase(new NodePostgresQueryable(pool), { schema: 'public' }),
  );
  await store.provision();
  const database = databaseOver(pool);

  await database.transaction(async (tx) => {
    await store.bind(tx).createChat({ id: 'outer', userId: 'user-1' });
    await assert.rejects(
      tx.queryable.transaction(async (queryable) => {
        const inner = new PostgresDatabaseTransaction(queryable, tx);
        await store.bind(inner).createChat({ id: 'inner', userId: 'user-1' });
        throw new Error('inner refused');
      }),
      /inner refused/,
    );
  });

  assert.deepStrictEqual(
    {
      outer: (await store.getChat('outer'))?.id,
      inner: (await store.getChat('inner'))?.id,
    },
    { outer: 'outer', inner: 'inner' },
  );
});

test('a bound write to a missing chat rejects with ChatNotFoundError naming it', async () => {
  await using server = await testPostgres.database();
  const pool = server.pool();
  const store = new ContextStore(
    new PostgresDatabase(new NodePostgresQueryable(pool), { schema: 'public' }),
  );
  await store.provision();
  const database = databaseOver(pool);
  const row = { chatId: 'no-such-chat', createdAt: 1 };
  const refused = (error: unknown) =>
    error instanceof ChatNotFoundError && error.chatId === 'no-such-chat';

  await assert.rejects(
    database.transaction((tx) =>
      store.bind(tx).addMessage({
        ...row,
        id: 'message-1',
        parentId: null,
        name: 'user',
        data: 'hi',
      }),
    ),
    refused,
  );
  await assert.rejects(
    database.transaction((tx) =>
      store.bind(tx).createBranch({
        ...row,
        id: 'branch-1',
        name: 'draft',
        headMessageId: null,
        isActive: false,
      }),
    ),
    refused,
  );
  await store.createChat({ id: 'chat-1', userId: 'user-1' });
  await store.addMessage({
    id: 'message-1',
    chatId: 'chat-1',
    parentId: null,
    name: 'user',
    data: 'hi',
    createdAt: 1,
  });
  await assert.rejects(
    database.transaction((tx) =>
      store.bind(tx).createCheckpoint({
        ...row,
        id: 'checkpoint-1',
        name: 'start',
        messageId: 'message-1',
      }),
    ),
    refused,
  );
});

test('a bound write that another foreign key refuses rejects with that violation, not with ChatNotFoundError', async () => {
  await using database = await testPostgres.database();
  const pool = database.pool();
  const store = new ContextStore(
    new PostgresDatabase(new NodePostgresQueryable(pool), { schema: 'public' }),
  );
  await store.createChat({ id: 'chat-1', userId: 'user-1' });

  await assert.rejects(
    databaseOver(pool).transaction((tx) =>
      store.bind(tx).createBranch({
        id: 'branch-1',
        chatId: 'chat-1',
        name: 'draft',
        headMessageId: 'no-such-message',
        isActive: false,
        createdAt: 1,
      }),
    ),
    PostgresForeignKeyConstraintViolationError,
  );
});

test('bound stores run on the transaction client alone, so a one-client pool completes', async () => {
  await using database = await testPostgres.database();
  const pool = database.pool({ max: 1 });
  const storeDatabase = new PostgresDatabase(new NodePostgresQueryable(pool), {
    schema: 'public',
  });
  const store = new ContextStore(storeDatabase);
  await store.provision();
  const streams = new StreamStore(storeDatabase);
  await streams.provision();

  await databaseOver(pool).transaction(async (tx) => {
    const boundStore = store.bind(tx);
    const boundStreams = streams.bind(tx);
    await boundStore.createChat({ id: 'chat-1', userId: 'user-1' });
    await boundStore.updateChat('chat-1', () => ({ title: 'Admitted' }));
    await boundStreams.createStream(stream('stream-1'));
    await boundStreams.updateStream('stream-1', () => ({
      status: 'running',
    }));
    assert.equal((await boundStore.getChat('chat-1'))?.title, 'Admitted');
  });

  assert.deepStrictEqual(
    {
      title: (await store.getChat('chat-1'))?.title,
      status: await streams.getStreamStatus('stream-1'),
    },
    { title: 'Admitted', status: 'running' },
  );
});

test('a store bound to a finished transaction refuses to query instead of using a released client', async () => {
  await using server = await testPostgres.database();
  const pool = server.pool();
  const storeDatabase = new PostgresDatabase(new NodePostgresQueryable(pool), {
    schema: 'public',
  });
  const store = new ContextStore(storeDatabase);
  await store.provision();
  const streams = new StreamStore(storeDatabase);
  await streams.provision();
  const database = databaseOver(pool);
  const committed = await database.transaction(async (tx) => ({
    store: store.bind(tx),
    streams: streams.bind(tx),
  }));
  class RefusedWithStores extends Error {
    readonly bound: typeof committed;
    constructor(bound: typeof committed) {
      super('refused');
      this.bound = bound;
    }
  }
  const rolledBack = await database
    .transaction(async (tx) => {
      throw new RefusedWithStores({
        store: store.bind(tx),
        streams: streams.bind(tx),
      });
    })
    .catch((error: unknown) => {
      if (error instanceof RefusedWithStores) return error.bound;
      throw error;
    });

  const finished = PostgresTransactionAlreadyClosedError;
  await assert.rejects(committed.store.getChat('chat-1'), finished);
  await assert.rejects(committed.streams.getStream('stream-1'), finished);
  await assert.rejects(rolledBack.store.getChat('chat-1'), finished);
  await assert.rejects(rolledBack.streams.getStream('stream-1'), finished);
});

test('parallel bound calls on one transaction are refused instead of interleaving their writes', async () => {
  await using database = await testPostgres.database();
  const pool = database.pool();
  const storeDatabase = new PostgresDatabase(new NodePostgresQueryable(pool), {
    schema: 'public',
  });
  const store = new ContextStore(storeDatabase);
  await store.provision();
  const streams = new StreamStore(storeDatabase);
  await streams.provision();

  await assert.rejects(
    databaseOver(pool).transaction((tx) =>
      Promise.all([
        store.bind(tx).createChat({ id: 'chat-1', userId: 'user-1' }),
        streams.bind(tx).createStream(stream('stream-1')),
      ]),
    ),
    OVERLAP,
  );

  assert.deepStrictEqual(
    {
      chat: await store.getChat('chat-1'),
      stream: await streams.getStream('stream-1'),
    },
    { chat: undefined, stream: undefined },
  );
});

test('plain reads beside each other on one transaction all run', async () => {
  await using database = await testPostgres.database();
  const pool = database.pool();
  const store = new ContextStore(databaseOver(pool));
  const streams = new StreamStore(databaseOver(pool));
  await streams.provision();
  await store.createChat({ id: 'chat-1', userId: 'user-1' });
  await store.createChat({ id: 'chat-2', userId: 'user-1' });

  const read = await databaseOver(pool).transaction(async (tx) => {
    const [one, two, status] = await Promise.all([
      store.bind(tx).getChat('chat-1'),
      store.bind(tx).getChat('chat-2'),
      streams.bind(tx).getStreamStatus('no-such-stream'),
    ]);
    return [one?.id, two?.id, status];
  });

  assert.deepStrictEqual(read, ['chat-1', 'chat-2', undefined]);
});

test('a plain write that is sent before an inner transaction begins beside it is stored with it', async () => {
  await using database = await testPostgres.database();
  const pool = database.pool();
  const store = new ContextStore(databaseOver(pool));
  await store.provision();
  const streams = new StreamStore(databaseOver(pool));
  await streams.provision();

  await databaseOver(pool).transaction((tx) =>
    Promise.all([
      streams.bind(tx).createStream(stream('stream-1')),
      store.bind(tx).createChat({ id: 'chat-1', userId: 'user-1' }),
    ]),
  );

  assert.deepStrictEqual(
    {
      chat: (await store.getChat('chat-1'))?.id,
      stream: await streams.getStream('stream-1'),
    },
    { chat: 'chat-1', stream: stream('stream-1') },
  );
});

void test.each(
  [
    { microtasks: 0 },
    { microtasks: 1 },
    { microtasks: 2 },
    { microtasks: 3 },
    { microtasks: 12 },
  ],
  ({ microtasks }) =>
    test(`a store call that the work leaves behind and that starts after ${microtasks} microtasks stores nothing, and the transaction rejects`, async () => {
      await using database = await testPostgres.database();
      const pool = database.pool();
      const store = new ContextStore(
        new PostgresDatabase(new NodePostgresQueryable(pool), {
          schema: 'public',
        }),
      );
      await store.provision();
      const leaked = Promise.withResolvers<unknown>();

      await assert.rejects(
        databaseOver(pool).transaction(async (tx) => {
          const bound = store.bind(tx);
          await bound.createChat({ id: 'own-chat', userId: 'user-1' });
          const leave = async () => {
            for (let passed = 0; passed < microtasks; passed++)
              await Promise.resolve();
            await bound.createChat({ id: 'leaked-chat', userId: 'user-1' });
          };
          leave().then(leaked.resolve, leaked.resolve);
        }),
        PostgresTransactionAlreadyClosedError,
      );

      assert.ok(
        (await leaked.promise) instanceof PostgresTransactionAlreadyClosedError,
      );
      assert.deepStrictEqual(
        {
          own: await store.getChat('own-chat'),
          leaked: await store.getChat('leaked-chat'),
        },
        { own: undefined, leaked: undefined },
      );
    }),
);

test('a store bound to an inner transaction that has ended is refused while the outer one goes on', async () => {
  await using server = await testPostgres.database();
  const pool = server.pool();
  const store = new ContextStore(databaseOver(pool));
  await store.provision();

  await databaseOver(pool).transaction(async (tx) => {
    const ended = await tx.queryable.transaction(async (queryable) =>
      store.bind(new PostgresDatabaseTransaction(queryable, tx)),
    );
    await assert.rejects(
      ended.createChat({ id: 'late', userId: 'user-1' }),
      PostgresTransactionAlreadyClosedError,
    );
    await assert.rejects(
      ended.getChat('late'),
      PostgresTransactionAlreadyClosedError,
    );
    await store.bind(tx).createChat({ id: 'outer', userId: 'user-1' });
  });

  assert.deepStrictEqual(
    {
      outer: (await store.getChat('outer'))?.id,
      late: await store.getChat('late'),
    },
    { outer: 'outer', late: undefined },
  );
});

test('a write to a missing chat rejects with ChatNotFoundError on a schema upgraded from the JSONB messages of an older release', async () => {
  await using server = await testPostgres.database();
  const pool = server.pool();
  await pool.query(
    await readFile(
      join(
        import.meta.dirname,
        '../../src/testing/jsonb-messages-7.109.0.fixture.sql',
      ),
      'utf8',
    ),
  );
  const store = new ContextStore(
    new PostgresDatabase(new NodePostgresQueryable(pool), {
      schema: 'zukhruf',
    }),
  );

  await assert.rejects(
    store.addMessage({
      id: 'message-1',
      chatId: 'no-such-chat',
      parentId: null,
      name: 'user',
      data: 'hi',
      createdAt: 1,
    }),
    (error: unknown) =>
      error instanceof ChatNotFoundError && error.chatId === 'no-such-chat',
  );
  assert.deepStrictEqual(
    {
      branchHead: (await store.getActiveBranch('chat-jsonb'))?.headMessageId,
      found: (await store.searchMessages('chat-jsonb', 'kept')).map(
        (hit) => hit.message.id,
      ),
    },
    { branchHead: 'msg-jsonb', found: ['msg-jsonb'] },
  );
});
