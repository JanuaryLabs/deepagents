import { untilAborted } from '@zukhruf/async';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { describe, it } from '@zukhruf/parameterized-test';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import { Sqlite } from '@zukhruf/testing/sqlite';
import assert from 'node:assert/strict';

import type { StoreCall } from '@deepagents/context';
import { DeletedConversationStore } from '@deepagents/sessions';

const sqlite = new Sqlite();
const postgres = new Postgres({ environment: process.env });

/** A fresh database with no tables. */
interface OpenDatabase extends AsyncDisposable {
  /** A store over a database object of its own, as each host builds one. */
  store(options?: { readonly migrate: boolean }): DeletedConversationStore;
  /** Changes what the database stores, so that the next provision rebuilds the table. */
  makeStale(): Promise<void>;
}

const engines: readonly {
  readonly name: string;
  open(): Promise<OpenDatabase>;
}[] = [
  {
    name: 'sqlite',
    async open() {
      const server = await sqlite.database();
      return {
        store: (options) =>
          new DeletedConversationStore(
            new SqliteDatabase(server.connection, options),
          ),
        // SQLite compares the text of the table.
        makeStale: async () => {
          server.connection.exec(
            'ALTER TABLE zukhruf_deleted_conversations ADD COLUMN note TEXT',
          );
        },
        [Symbol.asyncDispose]: () => server.cleanup(),
      };
    },
  },
  {
    name: 'postgres',
    async open() {
      const server = await postgres.database();
      const queryable = new NodePostgresQueryable(server.pool());
      return {
        store: (options) =>
          new DeletedConversationStore(
            new PostgresDatabase(queryable, { schema: 'public', ...options }),
          ),
        // Postgres compares the ledger, which a schema of older code lacks.
        makeStale: async () => {
          await queryable.query('DROP TABLE public.zukhruf_schema_drift', []);
        },
        [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
      };
    },
  },
];

void describe.each(engines, (engine) =>
  describe(engine.name, () => {
    describe('DeletedConversationStore on every engine', () => {
      it('records a deleted chat on an empty database, and a second host sees it and no other chat', async () => {
        await using database = await engine.open();

        await database.store().add('gone', 1);
        await database.store().add('gone', 2);

        const second = database.store();
        assert.deepEqual(
          [await second.has('gone'), await second.has('kept')],
          [true, false],
        );
      });

      it('writes nothing for a call whose signal has aborted', async () => {
        await using database = await engine.open();
        const store = database.store();
        const reason = new Error('the caller went away');

        await assert.rejects(
          store.add('gone', 1, { signal: AbortSignal.abort(reason) }),
          reason,
        );

        assert.equal(await store.has('gone'), false);
      });

      it('refuses an empty database that it may not migrate at each verb, and fits it once another store has made the table', async () => {
        await using database = await engine.open();
        const store = database.store({ migrate: false });
        const drift = { name: 'SchemaDriftError' };

        await assert.rejects(store.has('gone'), drift);
        await assert.rejects(store.add('gone', 1), drift);
        await database.store().provision();

        assert.equal(await store.has('gone'), false);
      });

      it('rebuilds a stale table at the first verb of a new host and keeps its tombstones', async () => {
        await using database = await engine.open();
        await database.store().add('gone', 1);
        await database.makeStale();
        await assert.rejects(database.store({ migrate: false }).has('gone'), {
          name: 'SchemaDriftError',
        });

        const kept = await database.store().has('gone');

        assert.equal(kept, true);
        assert.equal(
          await database.store({ migrate: false }).has('gone'),
          true,
        );
      });
    });
  }),
);

describe('DeletedConversationStore on Postgres', () => {
  it("a store bound to a transaction of a database on another schema records in the store's own schema, and commits and rolls back with the transaction", async () => {
    await using server = await postgres.database();
    const queryable = new NodePostgresQueryable(server.pool());
    const one = new DeletedConversationStore(
      new PostgresDatabase(queryable, { schema: 'one' }),
    );
    await one.provision();
    const database = new PostgresDatabase(queryable, { schema: 'two' });
    // The same table, so that a write to the wrong schema would succeed.
    const two = new DeletedConversationStore(database);
    await two.provision();

    await assert.rejects(
      database.transaction(async (tx) => {
        await one.bind(tx).add('refused', 1);
        throw new Error('admission refused');
      }),
      /admission refused/,
    );
    await database.transaction((tx) => one.bind(tx).add('admitted', 1));

    assert.deepEqual(
      {
        one: [await one.has('refused'), await one.has('admitted')],
        two: [await two.has('refused'), await two.has('admitted')],
      },
      { one: [false, true], two: [false, false] },
    );
  });

  const verbs: readonly {
    readonly name: string;
    readonly call: (
      store: DeletedConversationStore,
      options: StoreCall,
    ) => Promise<unknown>;
  }[] = [
    { name: 'add', call: (store, options) => store.add('late', 1, options) },
    { name: 'has', call: (store, options) => store.has('late', options) },
  ];
  void it.each(verbs, ({ name, call }) =>
    it(`${name} that waits for a lock of its table rejects with the reason of its signal, ends on the server and stores nothing`, async (t) => {
      await using server = await postgres.database();
      const pool = server.pool();
      const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
        schema: 'public',
      });
      const store = new DeletedConversationStore(database);
      await store.provision();
      const waiting = async () => {
        const { rows } = await pool.query<{ waiting: number }>(
          `SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        return rows[0]?.waiting;
      };
      const controller = new AbortController();
      const reason = new Error('the caller went away');

      await database.transaction(async (tx) => {
        await tx.queryable.query(
          'LOCK TABLE public.zukhruf_deleted_conversations IN ACCESS EXCLUSIVE MODE',
          [],
        );
        const late = call(store, { signal: controller.signal });
        const refused = assert.rejects(untilAborted(late, t.signal), reason);
        await waitFor(async () => assert.equal(await waiting(), 1), {
          signal: t.signal,
          interval: 25,
        });
        controller.abort(reason);
        await refused;
        await waitFor(async () => assert.equal(await waiting(), 0), {
          signal: t.signal,
          interval: 25,
        });
      });

      assert.equal(await store.has('late'), false);
    }),
  );
});
