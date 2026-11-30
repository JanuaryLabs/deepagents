import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert';
import { describe, it } from 'node:test';
import { setTimeout } from 'node:timers/promises';

import {
  PostgresNotifyChangeSource,
  PostgresStreamStore,
  StreamManager,
} from '@deepagents/context';

const testPostgres = new Postgres({ environment: process.env });

describe('StreamManager.watch on Postgres', () => {
  it('a watch nobody reads takes no connection, so it cannot read after its store closes', async () => {
    await using database = await testPostgres.database();
    const pool = database.pool();
    const store = await PostgresStreamStore.create({ pool });
    const changeSource = await PostgresNotifyChangeSource.create({ pool });
    try {
      const streams = new StreamManager({ store, changeSource });
      await streams.register('turn-1');
      let acquired = 0;
      pool.on('acquire', () => {
        acquired += 1;
      });

      const unread = streams.watch('turn-1');
      await setTimeout(100);

      assert.strictEqual(acquired, 0);
      await unread.cancel();
    } finally {
      await changeSource.close();
    }
  });
});
