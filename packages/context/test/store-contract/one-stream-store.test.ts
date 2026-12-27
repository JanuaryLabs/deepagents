import { untilAborted } from '@zukhruf/async';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { describe, it } from '@zukhruf/parameterized-test';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import { Sqlite } from '@zukhruf/testing/sqlite';
import assert from 'node:assert/strict';

import {
  type StoreCall,
  type StreamChunkData,
  StreamStore,
} from '@deepagents/context';

const sqlite = new Sqlite();
const postgres = new Postgres({ environment: process.env });

/** A fresh database with no tables. */
interface OpenDatabase extends AsyncDisposable {
  /** A store over a database object of its own, as each host builds one. */
  store(options?: { readonly migrate: boolean }): StreamStore;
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
          new StreamStore(new SqliteDatabase(server.connection, options)),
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
          new StreamStore(
            new PostgresDatabase(queryable, { schema: 'public', ...options }),
          ),
        [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
      };
    },
  },
];

function chunk(
  streamId: string,
  seq: number,
  data: StreamChunkData['data'],
): StreamChunkData {
  return { streamId, seq, data, createdAt: 1 };
}

void describe.each(engines, (engine) =>
  describe(engine.name, () => {
    describe('StreamStore on every engine', () => {
      it('makes its tables at the first verb, and a second host reads the stream', async () => {
        await using database = await engine.open();

        const { stream } = await database.store().register('turn-1');

        assert.deepEqual(await database.store().getStream('turn-1'), stream);
      });

      it('registers an id once: a second call gives the stream as it is now', async () => {
        await using database = await engine.open();
        const store = database.store();

        const first = await store.register('turn-1');
        const { stream: running } = await store.updateStream('turn-1', () => ({
          status: 'running',
          startedAt: 5,
        }));
        const second = await store.register('turn-1');

        assert.deepEqual(
          { first, second, ids: await store.listStreamIds() },
          {
            first: {
              created: true,
              stream: {
                id: 'turn-1',
                status: 'queued',
                createdAt: first.stream.createdAt,
                startedAt: null,
                finishedAt: null,
                cancelRequestedAt: null,
                error: null,
              },
            },
            second: { created: false, stream: running },
            ids: ['turn-1'],
          },
        );
      });

      it('stores no chunk of a batch when one of them names a missing stream', async () => {
        await using database = await engine.open();
        const store = database.store();
        await store.register('turn-1');

        await assert.rejects(
          store.appendChunks([
            chunk('turn-1', 0, { type: 'error', errorText: 'boom' }),
            chunk('no-such-stream', 0, { type: 'finish' }),
          ]),
          /foreign key/i,
        );

        assert.deepEqual(
          {
            chunks: await store.getChunks('turn-1'),
            status: await store.getStreamStatus('turn-1'),
          },
          { chunks: [], status: 'queued' },
        );
      });

      it('an ended stream takes a late error chunk and keeps its status', async () => {
        await using database = await engine.open();
        const store = database.store();
        await store.register('turn-1');
        await store.updateStreamStatus('turn-1', 'completed');
        const ended = await store.getStream('turn-1');
        const late = chunk('turn-1', 0, { type: 'error', errorText: 'late' });

        await store.appendChunks([late]);

        assert.deepEqual(
          {
            stream: await store.getStream('turn-1'),
            chunks: await store.getChunks('turn-1'),
          },
          { stream: ended, chunks: [late] },
        );
      });

      it('reopens an ended stream as a queued one with no chunks, and refuses a running one', async () => {
        await using database = await engine.open();
        const store = database.store();
        await store.register('turn-1');
        await store.appendChunks([chunk('turn-1', 0, { type: 'start' })]);
        await store.updateStreamStatus('turn-1', 'running');

        await assert.rejects(store.reopenStream('turn-1'), {
          message:
            'Cannot reopen stream "turn-1" with status "running". Only terminal streams can be reopened.',
        });
        await store.updateStreamStatus('turn-1', 'failed', { error: 'boom' });
        const reopened = await store.reopenStream('turn-1');

        assert.deepEqual(
          {
            reopened,
            stored: await store.getStream('turn-1'),
            chunks: await store.getChunks('turn-1'),
          },
          {
            reopened: {
              id: 'turn-1',
              status: 'queued',
              createdAt: reopened.createdAt,
              startedAt: null,
              finishedAt: null,
              cancelRequestedAt: null,
              error: null,
            },
            stored: reopened,
            chunks: [],
          },
        );
      });

      it('writes nothing for a call whose signal has aborted', async () => {
        await using database = await engine.open();
        const store = database.store();
        const reason = new Error('the caller went away');

        await assert.rejects(
          store.register('turn-1', { signal: AbortSignal.abort(reason) }),
          reason,
        );

        assert.equal(await store.getStream('turn-1'), undefined);
      });

      it('refuses an empty database that it may not migrate at each verb, and fits it once another store has made the tables', async () => {
        await using database = await engine.open();
        const store = database.store({ migrate: false });
        const drift = { name: 'SchemaDriftError' };

        await assert.rejects(store.getStream('turn-1'), drift);
        await assert.rejects(store.register('turn-1'), drift);
        await database.store().provision();

        assert.equal(await store.getStream('turn-1'), undefined);
      });
    });
  }),
);

describe('StreamStore on Postgres', () => {
  const verbs: readonly {
    readonly name: string;
    readonly call: (store: StreamStore, options: StoreCall) => Promise<unknown>;
  }[] = [
    {
      name: 'createStream',
      call: (store, options) =>
        store.createStream(
          {
            id: 'late',
            status: 'queued',
            createdAt: 1,
            startedAt: null,
            finishedAt: null,
            cancelRequestedAt: null,
            error: null,
          },
          options,
        ),
    },
    {
      name: 'register',
      call: (store, options) => store.register('late', options),
    },
    {
      name: 'getStream',
      call: (store, options) => store.getStream('ended', options),
    },
    {
      name: 'getStreamStatus',
      call: (store, options) => store.getStreamStatus('ended', options),
    },
    {
      name: 'listStreamIds',
      call: (store, options) => store.listStreamIds(options),
    },
    {
      name: 'listRunningStreamIds',
      call: (store, options) => store.listRunningStreamIds(options),
    },
    {
      name: 'updateStream',
      call: (store, options) =>
        store.updateStream(
          'queued',
          () => ({ status: 'running', startedAt: 5 }),
          options,
        ),
    },
    {
      name: 'updateStreamStatus',
      call: (store, options) =>
        store.updateStreamStatus('queued', 'running', options),
    },
    {
      name: 'appendChunks',
      call: (store, options) =>
        store.appendChunks([chunk('queued', 0, { type: 'start' })], options),
    },
    {
      name: 'appendChunks of an error, which ends the stream,',
      call: (store, options) =>
        store.appendChunks(
          [chunk('queued', 0, { type: 'error', errorText: 'late' })],
          options,
        ),
    },
    {
      name: 'getChunks',
      call: (store, options) =>
        store.getChunks('ended', undefined, undefined, options),
    },
    {
      name: 'deleteStream',
      call: (store, options) => store.deleteStream('ended', options),
    },
    {
      name: 'reopenStream',
      call: (store, options) => store.reopenStream('ended', options),
    },
  ];
  void it.each(verbs, ({ name, call }) =>
    it(`${name} that waits for a lock of its tables rejects with the reason of its signal, ends on the server and changes nothing`, async (t) => {
      await using server = await postgres.database();
      const pool = server.pool();
      const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
        schema: 'public',
      });
      const store = new StreamStore(database);
      await store.register('queued');
      await store.register('ended');
      await store.appendChunks([chunk('ended', 0, { type: 'start' })]);
      await store.updateStreamStatus('ended', 'completed');
      const stored = async () => ({
        ids: await store.listStreamIds(),
        queued: await store.getStream('queued'),
        ended: await store.getStream('ended'),
        chunks: [
          await store.getChunks('queued'),
          await store.getChunks('ended'),
        ],
      });
      const before = await stored();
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
          'LOCK TABLE public.streams, public.stream_chunks IN ACCESS EXCLUSIVE MODE',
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

      assert.deepEqual(await stored(), before);
    }),
  );
});
