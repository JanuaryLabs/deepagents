import { untilAborted } from '@zukhruf/async';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres, type PostgresDatabase } from '@zukhruf/testing/postgres';
import assert from 'node:assert';
import { describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { inspect } from 'node:util';
import pg from 'pg';

import {
  PostgresNotifyChangeSource,
  PostgresStoreDatabase,
  PostgresStreamStore,
  type PostgresStreamStoreOptions,
  type StreamChange,
  type StreamChunkData,
  type StreamData,
  StreamManager,
} from '@deepagents/context';

const AT = Date.UTC(2026, 0, 1);

/** Applies the source's declaration, as a host does before it opens the store and the source. */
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

/** What `PostgresNotifyChangeSource.create` of an earlier release ran at every open. */
function earlierReleaseNotifyDDL(schema: string): string {
  return `
CREATE OR REPLACE FUNCTION "${schema}"."notify_stream_chunks_insert"()
RETURNS TRIGGER AS $$
DECLARE
  changed_stream_id TEXT;
BEGIN
  FOR changed_stream_id IN
    SELECT DISTINCT stream_id FROM new_rows
  LOOP
    PERFORM pg_notify(
      'deepagents_stream_changes',
      json_build_object(
        'schema', TG_TABLE_SCHEMA,
        'streamId', changed_stream_id,
        'kind', 'chunks'
      )::text
    );
  END LOOP;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER "stream_chunks_notify_insert"
AFTER INSERT ON "${schema}"."stream_chunks"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION "${schema}"."notify_stream_chunks_insert"();

CREATE OR REPLACE FUNCTION "${schema}"."notify_stream_status_update"()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.status IS DISTINCT FROM NEW.status THEN
    PERFORM pg_notify(
      'deepagents_stream_changes',
      json_build_object(
        'schema', TG_TABLE_SCHEMA,
        'streamId', NEW.id,
        'kind', 'status'
      )::text
    );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER "streams_notify_status_update"
AFTER UPDATE OF status ON "${schema}"."streams"
FOR EACH ROW
EXECUTE FUNCTION "${schema}"."notify_stream_status_update"();
`;
}

const POSTGRES_18 = { image: 'postgres:18-alpine' };

const testPostgres = new Postgres({ ...POSTGRES_18, environment: process.env });
const NO_CHANGE = Symbol('no-change');

function testSchema(): string {
  return `stream_notify_${crypto.randomUUID().replaceAll('-', '_')}`;
}

function createStream(overrides?: Partial<StreamData>): StreamData {
  return {
    id: crypto.randomUUID(),
    status: 'queued',
    createdAt: AT,
    startedAt: null,
    finishedAt: null,
    cancelRequestedAt: null,
    error: null,
    ...overrides,
  };
}

function textDeltaChunk(
  seq: number,
  delta = `chunk-${seq}`,
): StreamChunkData['data'] {
  return { type: 'text-delta', id: `part-${seq}`, delta };
}

function createChunk(
  streamId: string,
  seq: number,
  data: StreamChunkData['data'] = textDeltaChunk(seq),
): StreamChunkData {
  return {
    streamId,
    seq,
    data,
    createdAt: AT,
  };
}

async function withNotifySource<T>(
  fn: (
    store: PostgresStreamStore,
    source: PostgresNotifyChangeSource,
    database: PostgresDatabase,
  ) => Promise<T>,
): Promise<T> {
  await using container = await testPostgres.database();

  const schema = testSchema();
  const store = await PostgresStreamStore.open(
    await withNotifyTables({
      pool: container.pool(),
      schema,
    }),
  );
  const source = await PostgresNotifyChangeSource.open({
    pool: container.pool(),
    schema,
  });
  try {
    return await fn(store, source, container);
  } finally {
    await source.close();
  }
}

/**
 * Call it once a later notification of the same LISTEN connection has arrived:
 * Postgres delivers them in commit order, so `promise` would have its change.
 */
async function expectNoChange(
  promise: Promise<IteratorResult<StreamChange>>,
  label: string,
): Promise<void> {
  await setImmediate();
  const result = await Promise.race([promise, Promise.resolve(NO_CHANGE)]);
  assert.strictEqual(result, NO_CHANGE, label);
}

describe('PostgreSQL Notify StreamChangeSource Integration', () => {
  it('open refuses a schema that has only the stream store tables, naming each notify function and trigger, and makes none of them', async () => {
    await using container = await testPostgres.database();
    const schema = testSchema();
    const pool = container.pool();
    await PostgresStreamStore.declaration(schema).apply(
      new NodePostgresQueryable(pool),
      {
        rows: 'keep',
      },
    );

    const failure = await PostgresNotifyChangeSource.open({
      pool,
      schema,
    }).catch((error: unknown) => error);
    const { rows: triggers } = await pool.query<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger
       WHERE tgrelid IN ($1::regclass, $2::regclass) AND NOT tgisinternal`,
      [`"${schema}"."streams"`, `"${schema}"."stream_chunks"`],
    );

    assert.ok(failure instanceof SchemaDriftError, inspect(failure));
    assert.deepStrictEqual(
      { objects: failure.objects, triggers },
      {
        objects: [
          {
            name: `${schema}.notify_stream_chunks_insert`,
            kind: 'function',
            drift: 'missing',
          },
          {
            name: `${schema}.stream_chunks.stream_chunks_notify_insert`,
            kind: 'trigger',
            drift: 'missing',
          },
          {
            name: `${schema}.notify_stream_status_update`,
            kind: 'function',
            drift: 'missing',
          },
          {
            name: `${schema}.streams.streams_notify_status_update`,
            kind: 'trigger',
            drift: 'missing',
          },
        ],
        triggers: [],
      },
    );
  });

  it('open on another channel than the applied one refuses both notify functions as stale', async () => {
    await using container = await testPostgres.database();
    const schema = testSchema();
    const pool = container.pool();
    await withNotifyTables({ pool, schema });

    const failure = await PostgresNotifyChangeSource.open({
      pool,
      schema,
      channel: 'another_channel',
    }).catch((error: unknown) => error);

    assert.ok(failure instanceof SchemaDriftError, inspect(failure));
    assert.deepStrictEqual(failure.objects, [
      {
        name: `${schema}.notify_stream_chunks_insert`,
        kind: 'function',
        drift: 'stale',
      },
      {
        name: `${schema}.notify_stream_status_update`,
        kind: 'function',
        drift: 'stale',
      },
    ]);
  });

  it('opens with a role that may not create in the schema, and wakes its subscriber on a chunk', async (t) => {
    await using container = await testPostgres.database();
    const schema = testSchema();
    const admin = container.pool();
    const store = await PostgresStreamStore.open(
      await withNotifyTables({ pool: admin, schema }),
    );
    const role = `stream_reader_${crypto.randomUUID().replaceAll('-', '_')}`;
    await admin.query(`
      CREATE ROLE "${role}" LOGIN PASSWORD 'reader';
      GRANT USAGE ON SCHEMA "${schema}" TO "${role}";
      GRANT SELECT ON ALL TABLES IN SCHEMA "${schema}" TO "${role}";
    `);
    const url = new URL(container.connectionString);
    url.username = role;
    url.password = 'reader';
    const readerPool = new pg.Pool({ connectionString: url.toString() });
    const ac = new AbortController();
    let source: PostgresNotifyChangeSource | undefined;
    try {
      const { rows } = await readerPool.query<{ may_create: boolean }>(
        `SELECT has_schema_privilege($1, 'CREATE') AS may_create`,
        [schema],
      );
      source = await PostgresNotifyChangeSource.open({
        pool: readerPool,
        schema,
      });
      const stream = createStream({ status: 'running', startedAt: AT });
      await store.createStream(stream);
      const subscription = source.subscribe(stream.id, ac.signal);
      const iterator = subscription[Symbol.asyncIterator]();
      await untilAborted(iterator.next(), t.signal);
      const nextChunk = iterator.next();
      await store.appendChunks([createChunk(stream.id, 0)]);

      assert.deepStrictEqual(
        {
          mayCreate: rows[0].may_create,
          next: await untilAborted(nextChunk, t.signal),
        },
        { mayCreate: false, next: { value: { kind: 'chunks' }, done: false } },
      );
    } finally {
      ac.abort();
      await source?.close();
      await readerPool.end();
      await admin.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}";`);
    }
  });

  it('a schema whose notify triggers an earlier release made at open fits once the declaration is applied, and still wakes subscribers', async (t) => {
    await using container = await testPostgres.database();
    const schema = testSchema();
    const pool = container.pool();
    await PostgresStreamStore.declaration(schema).apply(
      new NodePostgresQueryable(pool),
      {
        rows: 'keep',
      },
    );
    await pool.query(earlierReleaseNotifyDDL(schema));

    const store = await PostgresStreamStore.open(
      await withNotifyTables({ pool, schema }),
    );
    const source = await PostgresNotifyChangeSource.open({ pool, schema });
    const ac = new AbortController();
    try {
      const stream = createStream({ status: 'running', startedAt: AT });
      await store.createStream(stream);
      const subscription = source.subscribe(stream.id, ac.signal);
      const iterator = subscription[Symbol.asyncIterator]();
      await untilAborted(iterator.next(), t.signal);
      const nextChunk = iterator.next();
      await store.appendChunks([createChunk(stream.id, 0)]);
      const chunk = await untilAborted(nextChunk, t.signal);
      const nextStatus = iterator.next();
      await store.updateStreamStatus(stream.id, 'completed');

      assert.deepStrictEqual(
        { chunk, status: await untilAborted(nextStatus, t.signal) },
        {
          chunk: { value: { kind: 'chunks' }, done: false },
          status: { value: { kind: 'status' }, done: false },
        },
      );
    } finally {
      ac.abort();
      await source.close();
    }
  });

  it('a second apply of the declaration keeps the notify triggers', async (t) => {
    await using container = await testPostgres.database();
    const schema = testSchema();
    const pool = container.pool();
    await withNotifyTables({ pool, schema });
    const store = await PostgresStreamStore.open(
      await withNotifyTables({ pool, schema }),
    );
    const source = await PostgresNotifyChangeSource.open({ pool, schema });
    const ac = new AbortController();
    try {
      const stream = createStream({ status: 'running', startedAt: AT });
      await store.createStream(stream);
      const subscription = source.subscribe(stream.id, ac.signal);
      const iterator = subscription[Symbol.asyncIterator]();
      await untilAborted(iterator.next(), t.signal);
      const nextChunk = iterator.next();
      await store.appendChunks([createChunk(stream.id, 0)]);

      assert.deepStrictEqual(await untilAborted(nextChunk, t.signal), {
        value: { kind: 'chunks' },
        done: false,
      });
    } finally {
      ac.abort();
      await source.close();
    }
  });

  it('opens on applied triggers while other sources open at the same time', async (t) => {
    await using container = await testPostgres.database();
    const schema = testSchema();
    const store = await PostgresStreamStore.open(
      await withNotifyTables({
        pool: container.pool(),
        schema,
      }),
    );
    const results = await Promise.allSettled(
      Array.from({ length: 3 }, () =>
        PostgresNotifyChangeSource.open({
          pool: container.pool(),
          schema,
        }),
      ),
    );
    const sources = results.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : [],
    );
    const ac = new AbortController();
    try {
      assert.deepStrictEqual(
        results.map((result): unknown =>
          result.status === 'fulfilled' ? 'opened' : result.reason,
        ),
        ['opened', 'opened', 'opened'],
      );
      const stream = createStream({ status: 'running', startedAt: AT });
      await store.createStream(stream);
      const iterators = sources.map((source) =>
        source.subscribe(stream.id, ac.signal)[Symbol.asyncIterator](),
      );
      await Promise.all(
        iterators.map((iterator) => untilAborted(iterator.next(), t.signal)),
      );
      const nextChunks = iterators.map((iterator) => iterator.next());
      await store.appendChunks([createChunk(stream.id, 0)]);
      assert.deepStrictEqual(
        await Promise.all(
          nextChunks.map((next) => untilAborted(next, t.signal)),
        ),
        Array.from({ length: 3 }, () => ({
          value: { kind: 'chunks' },
          done: false,
        })),
      );
    } finally {
      ac.abort();
      await Promise.all(sources.map((source) => source.close()));
    }
  });

  it('should receive chunk and terminal status wakeups through LISTEN/NOTIFY', async (t) =>
    await withNotifySource(async (store, source) => {
      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);

      const ac = new AbortController();
      const subscription = source.subscribe(stream.id, ac.signal);
      const iterator = subscription[Symbol.asyncIterator]();
      try {
        assert.deepStrictEqual(await untilAborted(iterator.next(), t.signal), {
          value: { kind: 'tick' },
          done: false,
        });

        const nextChunk = iterator.next();
        await store.appendChunks([createChunk(stream.id, 0)]);
        assert.deepStrictEqual(await untilAborted(nextChunk, t.signal), {
          value: { kind: 'chunks' },
          done: false,
        });

        const nextStatus = iterator.next();
        await store.updateStreamStatus(stream.id, 'completed');
        assert.deepStrictEqual(await untilAborted(nextStatus, t.signal), {
          value: { kind: 'status' },
          done: false,
        });
      } finally {
        ac.abort();
        await iterator.return?.();
      }
    }));

  it('should filter unrelated stream IDs and schemas', async (t) =>
    await withNotifySource(async (store, source, database) => {
      const watched = createStream({ id: 'watched', status: 'running' });
      const other = createStream({ id: 'other', status: 'running' });
      await store.createStream(watched);
      await store.createStream(other);

      const otherSchema = testSchema();
      const otherStore = await PostgresStreamStore.open(
        await withNotifyTables({
          pool: database.pool(),
          schema: otherSchema,
        }),
      );
      const otherSource = await PostgresNotifyChangeSource.open({
        pool: database.pool(),
        schema: otherSchema,
      });

      const ac = new AbortController();
      const subscription = source.subscribe(watched.id, ac.signal);
      const iterator = subscription[Symbol.asyncIterator]();

      const otherSubscription = source.subscribe(other.id, ac.signal);
      const otherIterator = otherSubscription[Symbol.asyncIterator]();

      try {
        await untilAborted(iterator.next(), t.signal);
        await untilAborted(otherIterator.next(), t.signal);

        const pending = iterator.next();
        const otherChunk = otherIterator.next();
        await store.appendChunks([createChunk(other.id, 0)]);
        await untilAborted(otherChunk, t.signal);
        await expectNoChange(pending, 'unrelated stream id should be ignored');

        const otherSchemaStream = createStream({
          id: watched.id,
          status: 'running',
        });
        await otherStore.createStream(otherSchemaStream);
        await otherStore.appendChunks([createChunk(otherSchemaStream.id, 0)]);
        const laterChunk = otherIterator.next();
        await store.appendChunks([createChunk(other.id, 1)]);
        await untilAborted(laterChunk, t.signal);
        await expectNoChange(pending, 'unrelated schema should be ignored');

        await store.appendChunks([createChunk(watched.id, 0)]);
        assert.deepStrictEqual(await untilAborted(pending, t.signal), {
          value: { kind: 'chunks' },
          done: false,
        });
      } finally {
        ac.abort();
        await iterator.return?.();
        await otherIterator.return?.();
        await otherSource.close();
      }
    }));

  it('should let StreamManager drain chunks written before subscription readiness', async (t) =>
    await withNotifySource(async (store, source) => {
      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);
      await store.appendChunks([createChunk(stream.id, 0)]);
      await store.updateStreamStatus(stream.id, 'completed');

      const manager = new StreamManager({ store, changeSource: source });
      const received = await untilAborted(
        Array.fromAsync(manager.watch(stream.id)),
        t.signal,
      );

      assert.deepStrictEqual(received, [textDeltaChunk(0)]);
    }));

  it('should release the listener connection on abort and close', async (t) => {
    await using container = await testPostgres.database();

    const schema = testSchema();
    const pool = container.pool({ max: 1 });
    const store = await PostgresStreamStore.open(
      await withNotifyTables({ pool, schema }),
    );
    const source = await PostgresNotifyChangeSource.open({ pool, schema });

    const ac = new AbortController();
    const subscription = source.subscribe('stream-without-row', ac.signal);
    const iterator = subscription[Symbol.asyncIterator]();

    try {
      await untilAborted(iterator.next(), t.signal);
      ac.abort();
      await untilAborted(
        iterator.return?.() ??
          Promise.resolve<IteratorResult<StreamChange>>({
            done: true,
            value: undefined,
          }),
        t.signal,
      );

      const result = await untilAborted(
        pool.query<{ ok: number }>('SELECT 1 AS ok'),
        t.signal,
      );
      assert.strictEqual(result.rows[0].ok, 1);

      await source.close();
      const afterClose = await untilAborted(
        pool.query<{ ok: number }>('SELECT 1 AS ok'),
        t.signal,
      );
      assert.strictEqual(afterClose.rows[0].ok, 1);
    } finally {
      ac.abort();
      await iterator.return?.();
      await source.close();
    }
  });

  it('close() with a subscription still listening resolves once the LISTEN connection is back in its pool, so the host can end the pool right after it', async (t) => {
    await using container = await testPostgres.database();
    const schema = testSchema();
    const pool = container.pool();
    await PostgresStreamStore.open(await withNotifyTables({ pool, schema }));
    const source = await PostgresNotifyChangeSource.open({ pool, schema });
    const subscription = source.subscribe(
      'listening-at-close',
      new AbortController().signal,
    );
    const iterator = subscription[Symbol.asyncIterator]();
    await untilAborted(iterator.next(), t.signal);
    const next = iterator.next();

    await untilAborted(source.close(), t.signal);
    const checkedOut = pool.totalCount - pool.idleCount;

    assert.deepStrictEqual(
      { checkedOut, next: await untilAborted(next, t.signal) },
      { checkedOut: 0, next: { value: undefined, done: true } },
    );
  });

  it('should not leak a listener when closed during LISTEN setup', async (t) => {
    await using container = await testPostgres.database();

    const schema = testSchema();
    const pool = container.pool({ max: 1 });
    const store = await PostgresStreamStore.open(
      await withNotifyTables({ pool, schema }),
    );
    const source = await PostgresNotifyChangeSource.open({ pool, schema });

    const blocker = await pool.connect();
    let blockerReleased = false;
    const ac = new AbortController();
    const subscription = source.subscribe('pending-listen-stream', ac.signal);
    const iterator = subscription[Symbol.asyncIterator]();
    const first = iterator.next();

    try {
      // The subscriber's LISTEN setup waits for the pool's only connection.
      await waitFor(() => assert.strictEqual(pool.waitingCount, 1), {
        signal: t.signal,
      });
      const closePromise = source.close();
      await setImmediate();
      blocker.release();
      blockerReleased = true;

      await untilAborted(closePromise, t.signal);
      assert.deepStrictEqual(await untilAborted(first, t.signal), {
        value: undefined,
        done: true,
      });

      const result = await untilAborted(
        pool.query<{ ok: number }>('SELECT 1 AS ok'),
        t.signal,
      );
      assert.strictEqual(result.rows[0].ok, 1);
    } finally {
      ac.abort();
      if (!blockerReleased) {
        blocker.release();
      }
      await iterator.return?.();
      await source.close();
    }
  });

  it('concurrent first subscribers share one LISTEN connection', async (t) =>
    await withNotifySource(async (_store, source, database) => {
      const admin = database.pool({ max: 1 });
      const ac = new AbortController();
      const firstSubscription = source.subscribe('stream-a', ac.signal);
      const first = firstSubscription[Symbol.asyncIterator]();
      const secondSubscription = source.subscribe('stream-b', ac.signal);
      const second = secondSubscription[Symbol.asyncIterator]();
      try {
        const ticks = await untilAborted(
          Promise.all([first.next(), second.next()]),
          t.signal,
        );
        assert.deepStrictEqual(
          ticks.map((tick): unknown => tick.value),
          [{ kind: 'tick' }, { kind: 'tick' }],
        );

        const { rows } = await admin.query<{ listening: number }>(
          `SELECT count(*)::int AS listening FROM pg_stat_activity
           WHERE datname = current_database() AND query LIKE 'LISTEN %'`,
        );
        assert.strictEqual(rows[0].listening, 1);
      } finally {
        ac.abort();
        await first.return?.();
        await second.return?.();
      }
    }));

  it('a subscribe whose LISTEN setup fails rejects, and the next one listens', async (t) => {
    await using container = await testPostgres.database();
    const schema = testSchema();
    const pool = container.pool({
      max: 1,
      // Above one connect through an SSH forward to a remote engine.
      connectionTimeoutMillis: 2_000,
    });
    const store = await PostgresStreamStore.open(
      await withNotifyTables({ pool, schema }),
    );
    const source = await PostgresNotifyChangeSource.open({ pool, schema });
    // Holds the pool's only connection, so the LISTEN setup cannot connect.
    const blocker = await pool.connect();
    let blockerReleased = false;
    const ac = new AbortController();
    const failingSubscription = source.subscribe('setup-failure', ac.signal);
    const failing = failingSubscription[Symbol.asyncIterator]();
    const retriedSubscription = source.subscribe('setup-failure', ac.signal);
    const retried = retriedSubscription[Symbol.asyncIterator]();
    try {
      await assert.rejects(untilAborted(failing.next(), t.signal), {
        message: /timeout exceeded when trying to connect/,
      });

      blocker.release();
      blockerReleased = true;
      assert.deepStrictEqual(await untilAborted(retried.next(), t.signal), {
        value: { kind: 'tick' },
        done: false,
      });
    } finally {
      ac.abort();
      if (!blockerReleased) {
        blocker.release();
      }
      await failing.return?.();
      await retried.return?.();
      await source.close();
    }
  });

  it('fails subscribers when the LISTEN connection drops, then listens again', async (t) =>
    await withNotifySource(async (store, source, database) => {
      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);
      const admin = database.pool({ max: 1 });
      const ac = new AbortController();
      const droppedSubscription = source.subscribe(stream.id, ac.signal);
      const dropped = droppedSubscription[Symbol.asyncIterator]();
      const otherStreamSubscription = source.subscribe(
        'other-stream',
        ac.signal,
      );
      const otherStream = otherStreamSubscription[Symbol.asyncIterator]();
      const againSubscription = source.subscribe(stream.id, ac.signal);
      const again = againSubscription[Symbol.asyncIterator]();
      try {
        assert.deepStrictEqual(await untilAborted(dropped.next(), t.signal), {
          value: { kind: 'tick' },
          done: false,
        });
        assert.deepStrictEqual(
          await untilAborted(otherStream.next(), t.signal),
          { value: { kind: 'tick' }, done: false },
        );
        // Handled from the start: the drop can fail them before the query returns.
        const failures = Promise.all(
          [dropped, otherStream].map((subscription) =>
            assert.rejects(untilAborted(subscription.next(), t.signal), {
              message: /terminating connection due to administrator command/,
            }),
          ),
        );

        // What a database restart or an idle-connection kill does.
        const terminated = await admin.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
           WHERE datname = current_database()
             AND pid <> pg_backend_pid()
             AND query LIKE 'LISTEN %'`,
        );
        assert.strictEqual(terminated.rowCount, 1, 'one LISTEN connection');
        await failures;

        assert.deepStrictEqual(await untilAborted(again.next(), t.signal), {
          value: { kind: 'tick' },
          done: false,
        });
        const nextChunk = again.next();
        await store.appendChunks([createChunk(stream.id, 0)]);
        assert.deepStrictEqual(await untilAborted(nextChunk, t.signal), {
          value: { kind: 'chunks' },
          done: false,
        });
      } finally {
        ac.abort();
        await dropped.return?.();
        await otherStream.return?.();
        await again.return?.();
      }
    }));
});
