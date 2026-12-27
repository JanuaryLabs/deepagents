import { untilAborted } from '@zukhruf/async';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert';
import { describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import {
  PollingChangeSource,
  PostgresNotifyChangeSource,
  StreamManager,
  StreamStore,
} from '@deepagents/context';

const testPostgres = new Postgres({ environment: process.env });

describe('StreamManager.watch on Postgres', () => {
  it('a watch nobody reads takes no connection, so it cannot read after its store closes', async () => {
    await using database = await testPostgres.database();
    const pool = database.pool({ max: 1 });
    const storeDatabase = new PostgresDatabase(
      new NodePostgresQueryable(pool),
      { schema: 'public' },
    );
    const store = new StreamStore(storeDatabase);
    const changeSource = new PostgresNotifyChangeSource(storeDatabase, {
      pool,
    });
    try {
      const streams = new StreamManager({ store, changeSource });
      await streams.register('turn-1');
      const held = await pool.connect();
      let unread: ReturnType<StreamManager['watch']>;
      try {
        unread = streams.watch('turn-1');
        // A watch that subscribes asks for its connection within microtasks, and the only one is held.
        await setImmediate();

        assert.strictEqual(pool.waitingCount, 0);
      } finally {
        held.release();
      }
      await unread.cancel();
    } finally {
      await changeSource.close();
    }
  });

  it('a watch that its reader cancels ends the read that waits on the server', async (t) => {
    await using database = await testPostgres.database();
    const storeDatabase = new PostgresDatabase(
      new NodePostgresQueryable(database.pool()),
      { schema: 'public' },
    );
    const store = new StreamStore(storeDatabase);
    await store.register('turn-1');
    const streams = new StreamManager({
      store,
      changeSource: new PollingChangeSource({ reads: store }),
    });
    const waiting = async (count: number) => {
      const { rows } = await observer.query<{ waiting: number }>(
        `SELECT count(*)::int AS waiting FROM pg_locks
          WHERE relation = 'stream_chunks'::regclass AND NOT granted`,
      );
      assert.strictEqual(rows[0]?.waiting, count);
    };
    const observer = database.pool({ max: 1 });
    const holder = await database.pool().connect();
    try {
      await holder.query('BEGIN; LOCK TABLE stream_chunks');
      const reader = streams.watch('turn-1').getReader();
      const read = reader.read();
      await waitFor(() => waiting(1), { signal: t.signal });

      await reader.cancel();

      assert.deepStrictEqual(await untilAborted(read, t.signal), {
        value: undefined,
        done: true,
      });
      await waitFor(() => waiting(0), { signal: t.signal });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });
});
