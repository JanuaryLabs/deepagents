import { untilAborted } from '@zukhruf/async';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { describe, it } from '@zukhruf/parameterized-test';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import { Sqlite } from '@zukhruf/testing/sqlite';
import assert from 'node:assert/strict';

import { SandboxUseStore } from '@deepagents/agent';
import type { StoreCall } from '@deepagents/context';

const sqlite = new Sqlite();
const postgres = new Postgres({ environment: process.env });

/** A fresh database with no tables. */
interface OpenDatabase extends AsyncDisposable {
  /** A store over a database object of its own, as each host builds one. */
  store(options?: { readonly migrate: boolean }): SandboxUseStore;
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
          new SandboxUseStore(new SqliteDatabase(server.connection, options)),
        // SQLite compares the text of the table.
        makeStale: async () => {
          server.connection.exec(
            'ALTER TABLE zukhruf_sandbox_uses ADD COLUMN note TEXT',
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
          new SandboxUseStore(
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
    describe('SandboxUseStore on every engine', () => {
      it('records uses on an empty database, a second host reads the last one of each chat, and a forgotten chat loses its own alone', async () => {
        await using database = await engine.open();

        const first = database.store();
        const beforeAnyTurn = await first.record('chat-1', null);
        const usedAt = await first.record('chat-1', 'turn-1');
        const other = await first.record('chat-2', null);

        const second = database.store();
        const uses = async () => [
          await second.lastUse('chat-1'),
          await second.lastUse('chat-2'),
        ];
        const recorded = await uses();
        await first.forget('chat-1');
        assert.ok(usedAt >= beforeAnyTurn);
        assert.deepEqual(
          { recorded, left: await uses() },
          {
            recorded: [
              { turnId: 'turn-1', usedAt },
              { turnId: null, usedAt: other },
            ],
            left: [undefined, { turnId: null, usedAt: other }],
          },
        );
      });

      it('writes nothing for a call whose signal has aborted', async () => {
        await using database = await engine.open();
        const store = database.store();
        const reason = new Error('the caller went away');

        await assert.rejects(
          store.record('late', 'turn/late#1', {
            signal: AbortSignal.abort(reason),
          }),
          reason,
        );

        assert.equal(await store.lastUse('late'), undefined);
      });

      it('refuses an empty database that it may not migrate at each verb, and fits it once another store has made the table', async () => {
        await using database = await engine.open();
        const store = database.store({ migrate: false });
        const drift = { name: 'SchemaDriftError' };

        await assert.rejects(store.lastUse('early'), drift);
        await assert.rejects(store.record('early', 'turn/early#1'), drift);
        await assert.rejects(store.forget('chat-1'), drift);
        await database.store().provision();

        assert.equal(await store.lastUse('early'), undefined);
      });

      it('rebuilds a stale table at the first verb of a new host and keeps its rows', async () => {
        await using database = await engine.open();
        const before = database.store();
        await before.record('kept', 'turn/kept#1');
        const stored = await before.lastUse('kept');
        await database.makeStale();
        await assert.rejects(
          database.store({ migrate: false }).lastUse('kept'),
          { name: 'SchemaDriftError' },
        );

        const kept = await database.store().lastUse('kept');

        assert.notEqual(stored, undefined);
        assert.deepEqual(kept, stored);
        assert.deepEqual(
          await database.store({ migrate: false }).lastUse('kept'),
          stored,
        );
      });
    });
  }),
);

describe('SandboxUseStore on Postgres', () => {
  it("a store bound to a transaction of a database on another schema records in the store's own schema, and commits and rolls back with the transaction", async () => {
    await using server = await postgres.database();
    const queryable = new NodePostgresQueryable(server.pool());
    const one = new SandboxUseStore(
      new PostgresDatabase(queryable, { schema: 'one' }),
    );
    await one.provision();
    const database = new PostgresDatabase(queryable, { schema: 'two' });
    // The same table, so that a write to the wrong schema would succeed.
    const two = new SandboxUseStore(database);
    await two.provision();
    const stored = async (store: SandboxUseStore) => ({
      refused: (await store.lastUse('refused'))?.turnId,
      admitted: (await store.lastUse('admitted'))?.turnId,
    });

    await assert.rejects(
      database.transaction(async (tx) => {
        await one.bind(tx).record('refused', 'turn/refused#1');
        throw new Error('admission refused');
      }),
      /admission refused/,
    );
    await database.transaction((tx) =>
      one.bind(tx).record('admitted', 'turn/admitted#1'),
    );

    assert.deepEqual(
      { one: await stored(one), two: await stored(two) },
      {
        one: { refused: undefined, admitted: 'turn/admitted#1' },
        two: { refused: undefined, admitted: undefined },
      },
    );
  });

  const verbs: readonly {
    readonly name: string;
    readonly call: (
      store: SandboxUseStore,
      options: StoreCall,
    ) => Promise<unknown>;
  }[] = [
    {
      name: 'lastUse',
      call: (store, options) => store.lastUse('early', options),
    },
    {
      name: 'record',
      call: (store, options) => store.record('late', 'turn/late#1', options),
    },
    {
      name: 'forget',
      call: (store, options) => store.forget('early', options),
    },
  ];
  void it.each(verbs, ({ name, call }) =>
    it(`${name} that waits for a lock of its table rejects with the reason of its signal, ends on the server and changes nothing`, async (t) => {
      await using server = await postgres.database();
      const pool = server.pool();
      const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
        schema: 'public',
      });
      const store = new SandboxUseStore(database);
      await store.record('early', 'turn/early#1');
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
          'LOCK TABLE public.zukhruf_sandbox_uses IN ACCESS EXCLUSIVE MODE',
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
          early: (await store.lastUse('early'))?.turnId,
          late: (await store.lastUse('late'))?.turnId,
        },
        { early: 'turn/early#1', late: undefined },
      );
    }),
  );
});
