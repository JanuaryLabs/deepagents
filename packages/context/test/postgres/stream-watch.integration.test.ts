import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert';
import { describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import {
  PostgresNotifyChangeSource,
  PostgresStoreDatabase,
  PostgresStreamStore,
  type PostgresStreamStoreOptions,
  StreamManager,
} from '@deepagents/context';

/** Applies the notify source's declaration, which holds the stream store's, as a host does before it opens them. */
async function withNotifyTables(
  options: PostgresStreamStoreOptions,
): Promise<PostgresStreamStoreOptions> {
  const database = new PostgresStoreDatabase(options.pool, options.schema);
  await PostgresNotifyChangeSource.declaration(database.schema).apply(
    new NodePostgresQueryable(options.pool),
    { rows: 'keep' },
  );
  return options;
}

const testPostgres = new Postgres({ environment: process.env });

describe('StreamManager.watch on Postgres', () => {
  it('a watch nobody reads takes no connection, so it cannot read after its store closes', async () => {
    await using database = await testPostgres.database();
    const pool = database.pool({ max: 1 });
    const store = await PostgresStreamStore.open(
      await withNotifyTables({ pool }),
    );
    const changeSource = await PostgresNotifyChangeSource.open({ pool });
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
});
