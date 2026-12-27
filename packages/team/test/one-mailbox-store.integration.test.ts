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
import {
  InterAgentCommunicationTypes,
  MailboxStore,
  createInterAgentCommunication,
} from '@deepagents/team';

const sqlite = new Sqlite();
const postgres = new Postgres({ environment: process.env });

const root = { chatId: 'root', userId: 'user-1' };
const researcher = { chatId: 'researcher', userId: 'user-1' };

function mail(content: string) {
  return createInterAgentCommunication({
    author: root,
    recipient: researcher,
    content,
  });
}

/** A fresh database with no tables. */
interface OpenDatabase extends AsyncDisposable {
  /** A store over a database object of its own, as each host builds one. */
  store(options?: { readonly migrate: boolean }): MailboxStore;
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
          new MailboxStore(new SqliteDatabase(server.connection, options)),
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
          new MailboxStore(
            new PostgresDatabase(queryable, { schema: 'public', ...options }),
          ),
        [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
      };
    },
  },
];

void describe.each(engines, (engine) =>
  describe(engine.name, () => {
    describe('MailboxStore on every engine', () => {
      it('takes mail on an empty database, and a second host drains it', async () => {
        await using database = await engine.open();
        const sent = mail('first');

        const enqueued = await database.store().enqueue(sent);

        assert.deepEqual(
          { enqueued, drained: await database.store().drain(researcher) },
          { enqueued: { recipientActive: false }, drained: [sent] },
        );
      });

      it('writes nothing for a call whose signal has aborted', async () => {
        await using database = await engine.open();
        const store = database.store();
        const reason = new Error('the caller went away');

        await assert.rejects(
          store.enqueue(mail('late'), { signal: AbortSignal.abort(reason) }),
          reason,
        );

        assert.equal(await store.hasPending(researcher), false);
      });

      it('refuses an empty database that it may not migrate at each verb, and fits it once another store has made the tables', async () => {
        await using database = await engine.open();
        const store = database.store({ migrate: false });
        const drift = { name: 'SchemaDriftError' };

        await assert.rejects(store.hasPending(researcher), drift);
        await assert.rejects(store.enqueue(mail('early')), drift);
        await database.store().provision();

        assert.equal(await store.hasPending(researcher), false);
      });
    });
  }),
);

describe('MailboxStore on Postgres', () => {
  it('rebuilds the tables of a schema with no ledger at the first verb of a new host and keeps their rows', async () => {
    await using server = await postgres.database();
    const queryable = new NodePostgresQueryable(server.pool());
    const open = (options?: { readonly migrate: boolean }) =>
      new MailboxStore(
        new PostgresDatabase(queryable, { schema: 'public', ...options }),
      );
    const completion = createInterAgentCommunication({
      id: 'child-completion:stream-consumed',
      type: InterAgentCommunicationTypes.FinalAnswer,
      author: researcher,
      recipient: root,
      content: 'finished once',
    });
    const previous = open();
    await previous.enqueue(completion);
    await previous.drain(root);
    await previous.enqueue(mail('pending before'));
    await previous.beginTurn(researcher, 'turn-1');
    // A schema of older code has the tables and no ledger: each one is stale.
    await queryable.query('DROP TABLE public.zukhruf_schema_drift', []);
    await assert.rejects(open({ migrate: false }).hasPending(researcher), {
      name: 'SchemaDriftError',
    });

    const store = open();
    const enqueued = await store.enqueue(mail('sent after'));
    await store.enqueue(completion);

    assert.deepEqual(
      {
        enqueued,
        ended: await store.endTurn(researcher, 'turn-1'),
        consumed: await store.drain(root),
        pending: (await store.drain(researcher)).map(({ content }) => content),
      },
      {
        enqueued: { recipientActive: true },
        ended: { hasPending: true, turnEnded: true },
        consumed: [],
        pending: ['pending before', 'sent after'],
      },
    );
  });

  /** The verbs that take the recipient's lock. */
  const verbs: readonly {
    readonly name: string;
    readonly call: (
      store: MailboxStore,
      options: StoreCall,
    ) => Promise<unknown>;
  }[] = [
    {
      name: 'beginTurn',
      call: (store, options) => store.beginTurn(researcher, 'late', options),
    },
    {
      name: 'enqueue',
      call: (store, options) => store.enqueue(mail('late'), options),
    },
    {
      name: 'endTurn',
      call: (store, options) => store.endTurn(researcher, 'turn-1', options),
    },
    {
      name: 'drainLeadingQueueOnly',
      call: (store, options) =>
        store.drainLeadingQueueOnly(researcher, options),
    },
    {
      name: 'drain',
      call: (store, options) => store.drain(researcher, options),
    },
    {
      name: 'forget',
      call: (store, options) => store.forget(researcher, options),
    },
  ];
  void it.each(verbs, ({ name, call }) =>
    it(`${name} that waits for the recipient's lock rejects with the reason of its signal, ends on the server and changes nothing`, async (t) => {
      await using server = await postgres.database();
      const pool = server.pool();
      const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
        schema: 'public',
      });
      const store = new MailboxStore(database);
      await store.enqueue(mail('early'));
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
        await store.bind(tx).beginTurn(researcher, 'turn-1');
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
          ended: await store.endTurn(researcher, 'turn-1'),
          pending: (await store.drain(researcher)).map(
            ({ content }) => content,
          ),
        },
        {
          ended: { hasPending: true, turnEnded: true },
          pending: ['early'],
        },
      );
    }),
  );
});
