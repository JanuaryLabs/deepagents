import { untilAborted } from '@zukhruf/async';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { describe, it } from '@zukhruf/parameterized-test';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import { Sqlite } from '@zukhruf/testing/sqlite';
import assert from 'node:assert/strict';

import { AdmittedMessageStore } from '@deepagents/agent';
import type { StoreCall } from '@deepagents/context';

const sqlite = new Sqlite();
const postgres = new Postgres({ environment: process.env });

/** A fresh database with no tables. */
interface OpenDatabase extends AsyncDisposable {
  /** A store over a database object of its own, as each host builds one. */
  store(options?: { readonly migrate: boolean }): AdmittedMessageStore;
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
          new AdmittedMessageStore(
            new SqliteDatabase(server.connection, options),
          ),
        // SQLite compares the text of the table.
        makeStale: async () => {
          server.connection.exec(
            'ALTER TABLE zukhruf_admitted_messages ADD COLUMN note TEXT',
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
          new AdmittedMessageStore(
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
    describe('AdmittedMessageStore on every engine', () => {
      it('records digests on an empty database, a second host reads them, and a forgotten chat loses its own alone', async () => {
        await using database = await engine.open();

        const first = database.store();
        await first.record('turn-1', 'chat-1', 'digest-1');
        await first.record('turn-2', 'chat-1', 'digest-2');
        await first.record('turn-3', 'chat-2', 'digest-3');

        const second = database.store();
        const digests = async () => [
          await second.digestOf('turn-1'),
          await second.digestOf('turn-2'),
          await second.digestOf('turn-3'),
        ];
        const recorded = await digests();
        await first.forget('chat-1');
        assert.deepEqual(
          { recorded, left: await digests() },
          {
            recorded: ['digest-1', 'digest-2', 'digest-3'],
            left: [undefined, undefined, 'digest-3'],
          },
        );
      });

      it('refuses a second digest of one turn and keeps the first', async () => {
        await using database = await engine.open();
        const store = database.store();
        await store.record('turn-1', 'chat-1', 'digest-1');

        await assert.rejects(
          store.record('turn-1', 'chat-1', 'digest-2'),
          /unique/i,
        );

        assert.equal(await store.digestOf('turn-1'), 'digest-1');
      });

      it('writes nothing for a call whose signal has aborted', async () => {
        await using database = await engine.open();
        const store = database.store();
        const reason = new Error('the caller went away');

        await assert.rejects(
          store.record('late', 'chat-1', 'digest-late', {
            signal: AbortSignal.abort(reason),
          }),
          reason,
        );

        assert.equal(await store.digestOf('late'), undefined);
      });

      it('refuses an empty database that it may not migrate at each verb, and fits it once another store has made the table', async () => {
        await using database = await engine.open();
        const store = database.store({ migrate: false });
        const drift = { name: 'SchemaDriftError' };

        await assert.rejects(store.digestOf('early'), drift);
        await assert.rejects(
          store.record('early', 'chat-1', 'digest-early'),
          drift,
        );
        await assert.rejects(store.forget('chat-1'), drift);
        await database.store().provision();

        assert.equal(await store.digestOf('early'), undefined);
      });

      it('rebuilds a stale table at the first verb of a new host and keeps its rows', async () => {
        await using database = await engine.open();
        const before = database.store();
        await before.record('kept', 'chat-1', 'digest-kept');
        const stored = await before.digestOf('kept');
        await database.makeStale();
        await assert.rejects(
          database.store({ migrate: false }).digestOf('kept'),
          { name: 'SchemaDriftError' },
        );

        const kept = await database.store().digestOf('kept');

        assert.notEqual(stored, undefined);
        assert.deepEqual(kept, stored);
        assert.deepEqual(
          await database.store({ migrate: false }).digestOf('kept'),
          stored,
        );
      });
    });
  }),
);

describe('AdmittedMessageStore on Postgres', () => {
  it("a store bound to a transaction of a database on another schema records in the store's own schema, and commits and rolls back with the transaction", async () => {
    await using server = await postgres.database();
    const queryable = new NodePostgresQueryable(server.pool());
    const one = new AdmittedMessageStore(
      new PostgresDatabase(queryable, { schema: 'one' }),
    );
    await one.provision();
    const database = new PostgresDatabase(queryable, { schema: 'two' });
    // The same table, so that a write to the wrong schema would succeed.
    const two = new AdmittedMessageStore(database);
    await two.provision();
    const stored = async (store: AdmittedMessageStore) => ({
      refused: await store.digestOf('refused'),
      admitted: await store.digestOf('admitted'),
    });

    await assert.rejects(
      database.transaction(async (tx) => {
        await one.bind(tx).record('refused', 'chat-1', 'digest-refused');
        throw new Error('admission refused');
      }),
      /admission refused/,
    );
    await database.transaction((tx) =>
      one.bind(tx).record('admitted', 'chat-1', 'digest-admitted'),
    );

    assert.deepEqual(
      { one: await stored(one), two: await stored(two) },
      {
        one: { refused: undefined, admitted: 'digest-admitted' },
        two: { refused: undefined, admitted: undefined },
      },
    );
  });

  const verbs: readonly {
    readonly name: string;
    readonly call: (
      store: AdmittedMessageStore,
      options: StoreCall,
    ) => Promise<unknown>;
  }[] = [
    {
      name: 'digestOf',
      call: (store, options) => store.digestOf('early', options),
    },
    {
      name: 'record',
      call: (store, options) =>
        store.record('late', 'chat-1', 'digest-late', options),
    },
    {
      name: 'forget',
      call: (store, options) => store.forget('chat-1', options),
    },
  ];
  void it.each(verbs, ({ name, call }) =>
    it(`${name} that waits for a lock of its table rejects with the reason of its signal, ends on the server and changes nothing`, async (t) => {
      await using server = await postgres.database();
      const pool = server.pool();
      const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
        schema: 'public',
      });
      const store = new AdmittedMessageStore(database);
      await store.record('early', 'chat-1', 'digest-early');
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
          'LOCK TABLE public.zukhruf_admitted_messages IN ACCESS EXCLUSIVE MODE',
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

      assert.deepEqual(
        {
          early: await store.digestOf('early'),
          late: await store.digestOf('late'),
        },
        { early: 'digest-early', late: undefined },
      );
    }),
  );
});
