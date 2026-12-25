import { Backoff, Latch, untilAborted } from '@zukhruf/async';
import { describe, it } from '@zukhruf/parameterized-test';
import { open } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import { TestClock } from '@zukhruf/testing/clock';
import { Sqlite } from '@zukhruf/testing/sqlite';
import { StreamHarness } from '@zukhruf/testing/streams';
import {
  type UIMessageChunk,
  type UIMessageStreamWriter,
  createUIMessageStream,
  simulateReadableStream,
} from 'ai';
import assert from 'node:assert';
import { once } from 'node:events';
import type { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';

import {
  PollingChangeSource,
  type PollingTelemetryEvent,
  SqliteStreamStore,
  type StreamChange,
  type StreamChangeSource,
  type StreamChunkData,
  type StreamData,
  StreamManager,
  type StreamStatus,
  StreamStore,
  type StreamWatchTelemetryEvent,
  persistedWriter,
} from '@deepagents/context';

const AT = Date.UTC(2026, 0, 1);

/** Applies the stream store's declaration, as a host does before it opens the store. */
function withStreamTables(db: DatabaseSync): DatabaseSync {
  SqliteStreamStore.declaration.apply(db, { rows: 'keep' });
  return db;
}

const sqlite = new Sqlite();
const streamHarness = new StreamHarness();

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

class FlakyFlushStore extends SqliteStreamStore {
  readonly #appendFaults = [new Error('flush failed once')];

  override async appendChunks(chunks: StreamChunkData[]): Promise<void> {
    const fault = this.#appendFaults.shift();
    if (fault) throw fault;
    return super.appendChunks(chunks);
  }
}

class HeldAppendStore extends SqliteStreamStore {
  readonly batches: number[][] = [];
  readonly #entered: Latch[] = [];
  readonly #released: Latch<Error | undefined>[] = [];

  entered(call: number): Promise<void> {
    return (this.#entered[call] ??= new Latch()).wait();
  }

  release(call: number, error?: Error): void {
    (this.#released[call] ??= new Latch()).open(error);
  }

  override async appendChunks(chunks: StreamChunkData[]): Promise<void> {
    const call = this.batches.push(chunks.map(({ seq }) => seq)) - 1;
    (this.#entered[call] ??= new Latch()).open();
    const error = await (this.#released[call] ??= new Latch()).wait();
    if (error) throw error;
    return super.appendChunks(chunks);
  }
}

class TestChangeSource implements StreamChangeSource {
  subscribeCount = 0;
  cleanupCount = 0;
  readonly cleanupStarted = new Latch();
  /** Set it to hold the cleanup until the test opens it. */
  cleanupHeld: Latch | undefined;
  throwOnSubscribe = false;
  throwAfterFirstYield = false;

  async *subscribe(
    _streamId: string,
    signal: AbortSignal,
  ): AsyncIterable<StreamChange> {
    this.subscribeCount++;
    try {
      if (this.throwOnSubscribe) {
        throw new Error('subscribe failed');
      }
      yield { kind: 'tick' };
      if (this.throwAfterFirstYield) {
        throw new Error('mid-stream failure');
      }
      await new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
      });
    } finally {
      this.cleanupStarted.open();
      await this.cleanupHeld?.wait();
      this.cleanupCount++;
    }
  }
}

const FAST_WATCH_BACKOFF = new Backoff({
  initial: 20,
  multiplier: 2,
  max: 20,
  jitter: { kind: 'none' },
});

class FailFirstThenPollingChangeSource implements StreamChangeSource {
  attempts = 0;
  readonly firstFailure = new Latch();
  readonly #delegate: PollingChangeSource;

  constructor(store: StreamStore) {
    this.#delegate = new PollingChangeSource({
      reads: store,
      backoff: FAST_WATCH_BACKOFF,
      statusCheckEvery: 1,
    });
  }

  async *subscribe(
    streamId: string,
    signal: AbortSignal,
  ): AsyncIterable<StreamChange> {
    this.attempts++;
    if (this.attempts === 1) {
      this.firstFailure.open();
      throw new Error('transient cancellation subscription failure');
    }
    yield* this.#delegate.subscribe(streamId, signal);
  }
}

class AlwaysFailingChangeSource implements StreamChangeSource {
  readonly attemptTimes: number[] = [];
  readonly #attempted: Latch[] = [];

  attempted(count: number): Promise<void> {
    return (this.#attempted[count] ??= new Latch()).wait();
  }

  // Fails on the first next(), as a real source fails to connect.
  subscribe(): AsyncIterable<StreamChange> {
    return {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          this.attemptTimes.push(performance.now());
          (this.#attempted[this.attemptTimes.length] ??= new Latch()).open();
          throw new Error('persistent cancellation subscription failure');
        },
      }),
    };
  }
}

class YieldThenFailChangeSource implements StreamChangeSource {
  readonly attemptTimes: number[] = [];
  readonly #attempted: Latch[] = [];

  attempted(count: number): Promise<void> {
    return (this.#attempted[count] ??= new Latch()).wait();
  }

  async *subscribe(): AsyncIterable<StreamChange> {
    this.attemptTimes.push(performance.now());
    (this.#attempted[this.attemptTimes.length] ??= new Latch()).open();
    yield { kind: 'tick' };
    throw new Error('post-connect cancellation subscription failure');
  }
}

class FailNextStreamReadStore extends SqliteStreamStore {
  readonly #readFaults: Error[] = [];

  failNextStreamRead(): void {
    this.#readFaults.push(
      new Error('transient cancellation telemetry read failure'),
    );
  }

  override async getStream(streamId: string): Promise<StreamData | undefined> {
    const fault = this.#readFaults.shift();
    if (fault) throw fault;
    return super.getStream(streamId);
  }
}

/**
 * Answers a status write only once a poller with makeManager's backoff, started
 * before the write, has read the new status: a network store answers the writer
 * late while other connections already read the row.
 */
class LateStatusWriteAckStore extends SqliteStreamStore {
  override async updateStreamStatus(
    streamId: string,
    status: StreamStatus,
    options?: { error?: string },
  ): Promise<void> {
    const poller = new PollingChangeSource({
      reads: this,
      backoff: FAST_WATCH_BACKOFF,
      statusCheckEvery: 1,
    });
    const changes = poller.subscribe(streamId, new AbortController().signal);
    const polls = changes[Symbol.asyncIterator]();
    await polls.next();
    const nextPoll = polls.next();
    await super.updateStreamStatus(streamId, status, options);
    await nextPoll;
    await polls.return?.();
  }
}

/** Holds every status read until released; a released read reads the row then. */
class HeldStatusReadStore extends SqliteStreamStore {
  readonly #readHeld = new Latch();
  readonly #released = new Latch();

  readHeld(): Promise<void> {
    return this.#readHeld.wait();
  }

  releaseStatusReads(): void {
    this.#released.open();
  }

  override async getStreamStatus(
    streamId: string,
  ): Promise<StreamStatus | undefined> {
    this.#readHeld.open();
    await this.#released.wait();
    return super.getStreamStatus(streamId);
  }
}

interface ManagerHelperOptions {
  backoff?: Backoff;
  statusCheckEvery?: number;
  chunkPageSize?: number;
  onPoll?: (event: PollingTelemetryEvent) => void;
  onWatchEvent?: (event: StreamWatchTelemetryEvent) => void;
}

function waitForStatus(
  t: TestContext,
  store: StreamStore,
  streamId: string,
  target: StreamStatus,
): Promise<void> {
  return waitFor(
    async () => {
      assert.strictEqual(
        await store.getStreamStatus(streamId),
        target,
        `status="${target}" for ${streamId}`,
      );
    },
    { signal: t.signal, interval: 10 },
  );
}

function makeManager(
  store: StreamStore,
  options?: ManagerHelperOptions,
): StreamManager {
  const changeSource = new PollingChangeSource({
    reads: store,
    backoff: options?.backoff ?? FAST_WATCH_BACKOFF,
    statusCheckEvery: options?.statusCheckEvery ?? 1,
    onPoll: options?.onPoll,
  });
  return new StreamManager({
    store,
    changeSource,
    chunkPageSize: options?.chunkPageSize,
    onWatchEvent: options?.onWatchEvent,
  });
}

describe('Stream Chunks', () => {
  describe('createStream / getStream', () => {
    it('should create and retrieve a stream', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream();
      await store.createStream(stream);

      const retrieved = await store.getStream(stream.id);
      assert.ok(retrieved);
      assert.strictEqual(retrieved.id, stream.id);
      assert.strictEqual(retrieved.status, 'queued');
      assert.strictEqual(retrieved.startedAt, null);
      assert.strictEqual(retrieved.finishedAt, null);
      assert.strictEqual(retrieved.cancelRequestedAt, null);
      assert.strictEqual(retrieved.error, null);
    });

    it('should return undefined for non-existent stream', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const result = await store.getStream('non-existent');
      assert.strictEqual(result, undefined);
    });
  });

  describe('listStreamIds', () => {
    it('returns stream IDs filtered by status', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      await store.createStream(
        createStream({
          id: 'stream-queued',
          status: 'queued',
          createdAt: 1,
        }),
      );
      await store.createStream(
        createStream({
          id: 'stream-running-1',
          status: 'running',
          createdAt: 2,
        }),
      );
      await store.createStream(
        createStream({
          id: 'stream-running-2',
          status: 'running',
          createdAt: 3,
        }),
      );

      const running = await store.listStreamIds({ status: 'running' });
      assert.deepStrictEqual(running, ['stream-running-1', 'stream-running-2']);
    });

    it('returns all stream IDs when no filter is provided', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      await store.createStream(
        createStream({
          id: 'stream-a',
          status: 'queued',
          createdAt: 10,
        }),
      );
      await store.createStream(
        createStream({
          id: 'stream-b',
          status: 'completed',
          createdAt: 20,
        }),
      );

      const streamIds = await store.listStreamIds();
      assert.deepStrictEqual(streamIds, ['stream-a', 'stream-b']);
    });

    it('returns only the stream IDs that start with a literal prefix', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      for (const [createdAt, id, status] of [
        [1, 'turn:a_b%:2', 'running'],
        [2, 'turn:a_b%:1', 'completed'],
        [3, 'turn:aXbYZ:1', 'running'],
        [4, 'TURN:A_B%:1', 'running'],
        [5, 'other:turn:a_b%:1', 'running'],
      ] as const) {
        await store.createStream(createStream({ id, status, createdAt }));
      }
      const all = [
        'turn:a_b%:2',
        'turn:a_b%:1',
        'turn:aXbYZ:1',
        'TURN:A_B%:1',
        'other:turn:a_b%:1',
      ];

      assert.deepStrictEqual(
        await store.listStreamIds({ prefix: 'turn:a_b%:' }),
        ['turn:a_b%:2', 'turn:a_b%:1'],
      );
      assert.deepStrictEqual(
        await store.listStreamIds({ prefix: 'turn:a_b%:', status: 'running' }),
        ['turn:a_b%:2'],
      );
      assert.deepStrictEqual(await store.listStreamIds({ prefix: '' }), all);
      assert.deepStrictEqual(await store.listStreamIds(), all);
    });

    it('provides listRunningStreamIds as a store instance method', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      await store.createStream(
        createStream({
          id: 'stream-running',
          status: 'running',
          createdAt: 1,
        }),
      );
      await store.createStream(
        createStream({
          id: 'stream-completed',
          status: 'completed',
          createdAt: 2,
        }),
      );

      const running = await store.listRunningStreamIds();
      assert.deepStrictEqual(running, ['stream-running']);
    });
  });

  describe('Schema indexes', () => {
    it('creates indexes required for ordered stream listing queries', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      store.close();

      using db = open(database.path, { readOnly: true });

      const rows = db
        .prepare(
          `SELECT name
               FROM sqlite_master
               WHERE type = 'index'
                 AND tbl_name = 'streams'`,
        )
        .all();

      const indexNames = new Set(rows.map((row) => row.name));
      assert.ok(indexNames.has('idx_streams_created_at_id'));
      assert.ok(indexNames.has('idx_streams_status_created_at_id'));
    });
  });

  describe('Regression guards', () => {
    it('flushes custom progress data while the producer is still running', async (t) => {
      using database = open(':memory:');
      const store = new SqliteStreamStore(withStreamTables(database));
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);
      const progress = {
        type: 'data-progress',
        data: { status: 'started' },
        transient: true,
      } as const;
      using source = streamHarness.source<UIMessageChunk>();
      source.enqueue({ type: 'start', messageId: 'answer' });
      source.enqueue(progress);
      const persisted = streams.persist(source.stream, streamId);
      try {
        await waitFor(
          async () => {
            const chunks = await store.getChunks(streamId, -1);
            assert.deepStrictEqual(
              chunks.map(({ data }) => data),
              [{ type: 'start', messageId: 'answer' }, progress],
            );
          },
          { signal: t.signal },
        );
        assert.strictEqual(await store.getStreamStatus(streamId), 'running');
      } finally {
        source[Symbol.dispose]();
        await persisted;
      }
    });

    it('delivers each chunk to a watcher before the producer sends the next', async (t) => {
      using database = open(':memory:');
      const store = new SqliteStreamStore(withStreamTables(database));
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);
      using source = streamHarness.source<UIMessageChunk>();
      const persisted = streams.persist(source.stream, streamId);
      await using watcher = streamHarness.reader(streams.watch(streamId));
      const sendAndWatch = async (part: UIMessageChunk) => {
        source.enqueue(part);
        assert.deepStrictEqual(await untilAborted(watcher.read(), t.signal), {
          done: false,
          value: part,
        });
      };
      try {
        await sendAndWatch({ type: 'start', messageId: 'answer' });
        await sendAndWatch({ type: 'text-start', id: 'text-1' });
        await sendAndWatch({ type: 'text-delta', id: 'text-1', delta: 'Hel' });
        await sendAndWatch({ type: 'text-delta', id: 'text-1', delta: 'lo' });
        await sendAndWatch({ type: 'text-end', id: 'text-1' });
        source.close();
        await persisted;
        assert.deepStrictEqual(await watcher.read(), {
          done: true,
          value: undefined,
        });
      } finally {
        source[Symbol.dispose]();
        await persisted.catch(() => undefined);
      }
    });

    it('appends chunks that arrive during an in-flight append as the next batch', async (t) => {
      const store = new HeldAppendStore(withStreamTables(open(':memory:')));
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);
      const parts = [0, 1, 2, 3, 4].map((seq) => textDeltaChunk(seq));
      const allTaken = new Latch();
      let pulls = 0;
      const source = new ReadableStream<UIMessageChunk>(
        {
          pull(controller) {
            if (pulls < parts.length) {
              controller.enqueue(parts[pulls]);
            } else {
              controller.close();
              allTaken.open();
            }
            pulls++;
          },
        },
        { highWaterMark: 0 },
      );

      const persisted = streams.persist(source, streamId);
      try {
        await untilAborted(allTaken.wait(), t.signal);
        assert.deepStrictEqual(store.batches, [[0]]);

        store.release(0);
        await untilAborted(store.entered(1), t.signal);
        assert.deepStrictEqual(store.batches, [[0], [1, 2, 3, 4]]);

        store.release(1);
        await persisted;
        assert.deepStrictEqual(store.batches, [[0], [1, 2, 3, 4]]);
        assert.strictEqual(await store.getStreamStatus(streamId), 'completed');
        assert.deepStrictEqual(
          (await store.getChunks(streamId)).map(({ data }) => data),
          parts,
        );
      } finally {
        store.release(0);
        store.release(1);
        await persisted.catch(() => undefined);
        store.close();
      }
    });

    it('resolves a write only once the batch holding its chunk commits', async (t) => {
      const store = new HeldAppendStore(withStreamTables(open(':memory:')));
      const stream = createStream({ status: 'running', startedAt: AT });
      await store.createStream(stream);
      const parts = [0, 1, 2, 3].map((seq) => textDeltaChunk(seq));
      const writerReady = Promise.withResolvers<UIMessageStreamWriter>();
      const producerDone: PromiseWithResolvers<void> = Promise.withResolvers();
      await using output = streamHarness.reader(
        createUIMessageStream({
          execute: async ({ writer }) => {
            writerReady.resolve(writer);
            await producerDone.promise;
          },
        }),
      );
      try {
        const pw = await persistedWriter({
          writer: await writerReady.promise,
          store,
          streamId: stream.id,
        });

        const committed: number[] = [];
        const writes = parts.map((part, index) =>
          pw.writer.write(part).then(() => {
            committed.push(index);
          }),
        );
        await untilAborted(store.entered(0), t.signal);
        assert.deepStrictEqual(store.batches, [[0]]);

        store.release(0);
        await untilAborted(store.entered(1), t.signal);
        await writes[0];
        assert.deepStrictEqual(store.batches, [[0], [1, 2, 3]]);
        assert.deepStrictEqual(committed, [0]);

        store.release(1);
        await Promise.all(writes);
        assert.deepStrictEqual(committed, [0, 1, 2, 3]);
        assert.deepStrictEqual(
          (await store.getChunks(stream.id)).map(({ data }) => data),
          parts,
        );

        producerDone.resolve();
        assert.deepStrictEqual(await output.collectUntilError(), {
          status: 'completed',
          chunks: parts,
        });
      } finally {
        store.release(0);
        store.release(1);
        producerDone.resolve();
        store.close();
      }
    });

    it('should fail the stream and reject persist when an append fails', async () => {
      const store = new FlakyFlushStore(withStreamTables(open(':memory:')));
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);
      try {
        await assert.rejects(
          streams.persist(
            simulateReadableStream<UIMessageChunk>({
              chunks: [
                { type: 'text-start', id: 'part-1' },
                { type: 'text-delta', id: 'part-1', delta: 'hello' },
                { type: 'text-end', id: 'part-1' },
              ],
            }),
            streamId,
          ),
          /flush failed once/,
        );

        const stream = await store.getStream(streamId);
        assert.strictEqual(stream?.status, 'failed');
        assert.strictEqual(stream.error, 'flush failed once');
      } finally {
        store.close();
      }
    });

    it('should reject when the append in flight at cancellation fails', async (t) => {
      const store = new HeldAppendStore(withStreamTables(open(':memory:')));
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);
      const cancelDetected = new Latch();
      using source = streamHarness.source<UIMessageChunk>();
      source.enqueue({ type: 'text-start', id: 'part-1' });
      const persisted = streams.persist(source.stream, streamId, {
        onCancelDetected: () => cancelDetected.open(),
      });
      try {
        await untilAborted(store.entered(0), t.signal);
        await streams.cancel(streamId);
        await untilAborted(cancelDetected.wait(), t.signal);

        store.release(0, new Error('append failed after cancel'));
        await assert.rejects(persisted, /append failed after cancel/);
        assert.strictEqual(await store.getStreamStatus(streamId), 'cancelled');
      } finally {
        store.release(0);
        await persisted.catch(() => undefined);
        store.close();
      }
    });

    it('should reject when aborted flush fails during persist', async (t) => {
      const store = new FlakyFlushStore(withStreamTables(open(':memory:')));
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);

      const chunksBuffered: PromiseWithResolvers<void> =
        Promise.withResolvers();
      let pullCount = 0;
      let closeSource!: () => void;
      const source = new ReadableStream({
        start(controller) {
          closeSource = () => controller.close();
        },
        pull(controller) {
          if (pullCount === 0) {
            controller.enqueue({ type: 'text-start', id: 'part-1' });
          } else if (pullCount === 1) {
            controller.enqueue({
              type: 'text-delta',
              id: 'part-1',
              delta: 'hello',
            });
          } else {
            chunksBuffered.resolve();
          }
          pullCount++;
        },
      });

      const persistPromise = streams.persist(source, streamId);
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(() => store.close());
      cleanup.defer(async () => {
        await persistPromise.catch(() => undefined);
      });
      cleanup.defer(() => streams.cancel(streamId));
      cleanup.defer(() => {
        try {
          closeSource();
        } catch (error) {
          // persist may already have cancelled and closed the source.
          if (!(error instanceof TypeError && 'code' in error)) throw error;
          if (error.code !== 'ERR_INVALID_STATE') throw error;
        }
      });

      await waitForStatus(t, store, streamId, 'running');
      await untilAborted(chunksBuffered.promise, t.signal);
      await streams.cancel(streamId);

      await assert.rejects(() => persistPromise, /flush failed once/);
    });

    it('should record a stream that ended by abort as cancelled', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);

      await streams.persist(
        simulateReadableStream<UIMessageChunk>({
          chunks: [
            { type: 'text-start', id: 'part-1' },
            { type: 'text-delta', id: 'part-1', delta: 'partial' },
            { type: 'abort' },
          ],
        }),
        streamId,
      );

      assert.strictEqual(await store.getStreamStatus(streamId), 'cancelled');
    });

    it('should expose explicit close() for sqlite stream store lifecycle', () => {
      const store = new SqliteStreamStore(withStreamTables(open(':memory:')));
      assert.strictEqual(typeof store.close, 'function');
      store.close();
      store.close();
    });
  });

  describe('upsertStream', () => {
    it('should create a new stream and return created: true', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream();
      const result = await store.upsertStream(stream);

      assert.strictEqual(result.created, true);
      assert.strictEqual(result.stream.id, stream.id);
      assert.strictEqual(result.stream.status, 'queued');
      assert.strictEqual(result.stream.createdAt, stream.createdAt);
    });

    it('should return existing stream unchanged with created: false on conflict', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream();
      const first = await store.upsertStream(stream);
      assert.strictEqual(first.created, true);

      await store.updateStreamStatus(stream.id, 'running');

      const second = await store.upsertStream({
        ...stream,
        createdAt: Date.now() + 1000,
      });

      assert.strictEqual(second.created, false);
      assert.strictEqual(second.stream.status, 'running');
      assert.strictEqual(second.stream.createdAt, stream.createdAt);
    });

    it('should not overwrite existing stream data with conflicting input', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const original = createStream();
      await store.upsertStream(original);

      const conflicting = {
        ...original,
        status: 'running' as const,
        createdAt: Date.now() + 9999,
      };
      const result = await store.upsertStream(conflicting);

      assert.strictEqual(result.created, false);
      assert.strictEqual(result.stream.status, 'queued');
      assert.strictEqual(result.stream.createdAt, original.createdAt);
    });

    it('should preserve completed stream with finishedAt on conflict', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream();
      await store.upsertStream(stream);
      await store.updateStreamStatus(stream.id, 'running');
      await store.updateStreamStatus(stream.id, 'completed');

      const result = await store.upsertStream({
        ...stream,
        createdAt: Date.now() + 1000,
      });

      assert.strictEqual(result.created, false);
      assert.strictEqual(result.stream.status, 'completed');
      assert.ok((result.stream.finishedAt ?? 0) > 0);
    });

    it('should preserve failed stream with error field on conflict', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream();
      await store.upsertStream(stream);
      await store.updateStreamStatus(stream.id, 'running');
      await store.updateStreamStatus(stream.id, 'failed', {
        error: 'something broke',
      });

      const result = await store.upsertStream({
        ...stream,
        createdAt: Date.now() + 1000,
      });

      assert.strictEqual(result.created, false);
      assert.strictEqual(result.stream.status, 'failed');
      assert.strictEqual(result.stream.error, 'something broke');
      assert.ok((result.stream.finishedAt ?? 0) > 0);
    });

    it('should preserve cancelled stream with cancelRequestedAt on conflict', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream();
      await store.upsertStream(stream);
      await store.updateStreamStatus(stream.id, 'cancelled');

      const result = await store.upsertStream({
        ...stream,
        createdAt: Date.now() + 1000,
      });

      assert.strictEqual(result.created, false);
      assert.strictEqual(result.stream.status, 'cancelled');
      assert.ok((result.stream.cancelRequestedAt ?? 0) > 0);
      assert.ok((result.stream.finishedAt ?? 0) > 0);
    });

    it('should treat deleted stream as fresh insert on re-upsert', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream();
      await store.upsertStream(stream);
      await store.deleteStream(stream.id);

      const result = await store.upsertStream({
        ...stream,
        createdAt: Date.now() + 5000,
      });

      assert.strictEqual(result.created, true);
      assert.strictEqual(result.stream.status, 'queued');
    });

    it('should not disturb existing chunks on conflict', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream();
      await store.upsertStream(stream);
      await store.updateStreamStatus(stream.id, 'running');

      const chunks = [
        createChunk(stream.id, 0),
        createChunk(stream.id, 1),
        createChunk(stream.id, 2),
      ];
      await store.appendChunks(chunks);

      await store.upsertStream({
        ...stream,
        createdAt: Date.now() + 1000,
      });

      const retrieved = await store.getChunks(stream.id);
      assert.strictEqual(retrieved.length, 3);
      assert.strictEqual(retrieved[0].seq, 0);
      assert.strictEqual(retrieved[1].seq, 1);
      assert.strictEqual(retrieved[2].seq, 2);
    });
  });

  describe('StreamManager.register() idempotency', () => {
    it('should return created: true on first call', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const manager = makeManager(store);
      const streamId = crypto.randomUUID();
      const result = await manager.register(streamId);
      assert.strictEqual(result.created, true);
      assert.strictEqual(result.stream.id, streamId);
      assert.strictEqual(result.stream.status, 'queued');
    });

    it('should return created: false on duplicate call', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const manager = makeManager(store);
      const streamId = crypto.randomUUID();
      await manager.register(streamId);
      const result = await manager.register(streamId);
      assert.strictEqual(result.created, false);
    });

    it('should not overwrite status of existing stream', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const manager = makeManager(store);
      const streamId = crypto.randomUUID();
      await manager.register(streamId);
      await store.updateStreamStatus(streamId, 'running');

      const result = await manager.register(streamId);
      assert.strictEqual(result.stream.status, 'running');
    });

    it('should not reset completed stream to queued', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const manager = makeManager(store);
      const streamId = crypto.randomUUID();
      await manager.register(streamId);
      await store.updateStreamStatus(streamId, 'running');
      await store.updateStreamStatus(streamId, 'completed');

      const result = await manager.register(streamId);
      assert.strictEqual(result.created, false);
      assert.strictEqual(result.stream.status, 'completed');
      assert.ok((result.stream.finishedAt ?? 0) > 0);
    });

    it('should not reset failed stream to queued', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const manager = makeManager(store);
      const streamId = crypto.randomUUID();
      await manager.register(streamId);
      await store.updateStreamStatus(streamId, 'running');
      await store.updateStreamStatus(streamId, 'failed', {
        error: 'timeout',
      });

      const result = await manager.register(streamId);
      assert.strictEqual(result.created, false);
      assert.strictEqual(result.stream.status, 'failed');
      assert.strictEqual(result.stream.error, 'timeout');
    });

    it('should not reset cancelled stream to queued', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const manager = makeManager(store);
      const streamId = crypto.randomUUID();
      await manager.register(streamId);
      await store.updateStreamStatus(streamId, 'cancelled');

      const result = await manager.register(streamId);
      assert.strictEqual(result.created, false);
      assert.strictEqual(result.stream.status, 'cancelled');
      assert.ok((result.stream.cancelRequestedAt ?? 0) > 0);
    });
  });

  describe('updateStreamStatus', () => {
    it('should transition to running and set startedAt', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream();
      await store.createStream(stream);

      await store.updateStreamStatus(stream.id, 'running');

      const updated = await store.getStream(stream.id);
      assert.ok(updated);
      assert.strictEqual(updated.status, 'running');
      assert.strictEqual(typeof updated.startedAt, 'number');
      assert.strictEqual(updated.finishedAt, null);
    });

    it('should transition to completed and set finishedAt', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);

      await store.updateStreamStatus(stream.id, 'completed');

      const updated = await store.getStream(stream.id);
      assert.ok(updated);
      assert.strictEqual(updated.status, 'completed');
      assert.strictEqual(typeof updated.finishedAt, 'number');
    });

    it('should transition to failed with error message', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);

      await store.updateStreamStatus(stream.id, 'failed', {
        error: 'connection timeout',
      });

      const updated = await store.getStream(stream.id);
      assert.ok(updated);
      assert.strictEqual(updated.status, 'failed');
      assert.strictEqual(typeof updated.finishedAt, 'number');
      assert.strictEqual(updated.error, 'connection timeout');
    });

    it('should transition to cancelled and set both cancelRequestedAt and finishedAt', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);

      await store.updateStreamStatus(stream.id, 'cancelled');

      const updated = await store.getStream(stream.id);
      assert.ok(updated);
      assert.strictEqual(updated.status, 'cancelled');
      assert.strictEqual(typeof updated.cancelRequestedAt, 'number');
      assert.strictEqual(typeof updated.finishedAt, 'number');
    });
  });

  describe('updateStream', () => {
    it('allows exactly one caller to transition a queued stream', async () => {
      await using database = await sqlite.database();
      const first = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      using secondConnection = open(database.path);
      const second = new SqliteStreamStore(withStreamTables(secondConnection));
      const stream = createStream();

      await first.createStream(stream);
      const transition = (store: SqliteStreamStore) =>
        store.updateStream(stream.id, ({ status }) =>
          status === 'queued'
            ? { status: 'running', startedAt: AT }
            : undefined,
        );

      const results = await Promise.all([
        transition(first),
        transition(second),
      ]);

      assert.strictEqual(results.filter(({ updated }) => updated).length, 1);
      assert.strictEqual(await first.getStreamStatus(stream.id), 'running');
    });

    it("rejects with SQLite's busy error when another process holds the write lock past the busy timeout", async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream();
      await store.createStream(stream);
      // The caller owns this connection; a short timeout keeps the wait brief.
      database.connection.exec('PRAGMA busy_timeout = 50');
      await using lock = await sqlite.writeLock(database.path, 2_000);

      await assert.rejects(
        store.updateStream(stream.id, () => ({ status: 'running' })),
        { errcode: 5, message: /database is locked/ },
      );
    });

    it("waits for another process's write transaction and then applies the update", async () => {
      await using database = await sqlite.database();
      // The caller's connection sets the wait: open() gives it 5 s.
      using connection = open(database.path);
      const store = new SqliteStreamStore(withStreamTables(connection));
      const stream = createStream();
      await store.createStream(stream);

      {
        await using lock = await sqlite.writeLock(database.path, 200);
        const result = await store.updateStream(stream.id, () => ({
          status: 'running',
        }));
        assert.strictEqual(result.updated, true);
      }

      assert.strictEqual(await store.getStreamStatus(stream.id), 'running');
    });
  });

  describe('appendChunks / getChunks', () => {
    it('should append and retrieve chunks in order', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream();
      await store.createStream(stream);

      await store.appendChunks([createChunk(stream.id, 0)]);
      await store.appendChunks([createChunk(stream.id, 1)]);
      await store.appendChunks([createChunk(stream.id, 2)]);

      const chunks = await store.getChunks(stream.id);
      assert.strictEqual(chunks.length, 3);
      assert.strictEqual(chunks[0].seq, 0);
      assert.strictEqual(chunks[1].seq, 1);
      assert.strictEqual(chunks[2].seq, 2);
    });

    it("rejects with SQLite's disk-full error when the database runs out of space mid-append", async () => {
      using connection = open(':memory:');
      const store = new SqliteStreamStore(withStreamTables(connection));
      const stream = createStream();
      await store.createStream(stream);
      // Capping the page count stands in for a full disk: SQLite ends the
      // transaction itself when a write cannot get another page.
      const pageCount = connection.prepare('PRAGMA page_count').get()?.[
        'page_count'
      ];
      assert.strictEqual(typeof pageCount, 'number');
      connection.exec(`PRAGMA max_page_count = ${Number(pageCount)}`);

      await assert.rejects(
        store.appendChunks([
          createChunk(stream.id, 0, textDeltaChunk(0, 'x'.repeat(200_000))),
        ]),
        { errcode: 13, message: /database or disk is full/ },
      );
    });

    it('should retrieve chunks from a given sequence', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream();
      await store.createStream(stream);

      for (let i = 0; i < 10; i++) {
        await store.appendChunks([createChunk(stream.id, i)]);
      }

      const chunks = await store.getChunks(stream.id, 5);
      assert.strictEqual(chunks.length, 5);
      assert.strictEqual(chunks[0].seq, 5);
      assert.strictEqual(chunks[4].seq, 9);
    });

    it('should respect limit parameter', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream();
      await store.createStream(stream);

      for (let i = 0; i < 10; i++) {
        await store.appendChunks([createChunk(stream.id, i)]);
      }

      const chunks = await store.getChunks(stream.id, 0, 3);
      assert.strictEqual(chunks.length, 3);
      assert.strictEqual(chunks[0].seq, 0);
      assert.strictEqual(chunks[2].seq, 2);
    });

    it('should preserve chunk data through serialization', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream();
      await store.createStream(stream);

      const complexData: StreamChunkData['data'] = {
        type: 'tool-output-available',
        toolCallId: 'tool-1',
        output: { query: 'hello world', limit: 10 },
      };
      await store.appendChunks([createChunk(stream.id, 0, complexData)]);

      const chunks = await store.getChunks(stream.id);
      assert.deepStrictEqual(chunks[0].data, complexData);
    });

    it('should return empty array for stream with no chunks', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream();
      await store.createStream(stream);

      const chunks = await store.getChunks(stream.id);
      assert.strictEqual(chunks.length, 0);
    });
  });

  describe('appendChunks (batch)', () => {
    it('should append multiple chunks in a single batch', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream();
      await store.createStream(stream);

      const chunks = Array.from({ length: 20 }, (_, i) =>
        createChunk(stream.id, i),
      );
      await store.appendChunks(chunks);

      const retrieved = await store.getChunks(stream.id);
      assert.strictEqual(retrieved.length, 20);
      assert.strictEqual(retrieved[0].seq, 0);
      assert.strictEqual(retrieved[19].seq, 19);
    });

    it('should handle empty batch', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      await store.appendChunks([]);
    });

    it('should atomically append chunks and fail a stream', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);

      const errorChunk: StreamChunkData['data'] = {
        type: 'error',
        errorText: 'direct failure',
      };

      await store.appendChunks([createChunk(stream.id, 0, errorChunk)]);

      const updated = await store.getStream(stream.id);
      assert.ok(updated);
      assert.strictEqual(updated.status, 'failed');
      assert.strictEqual(updated.error, 'direct failure');
      assert.strictEqual(typeof updated.finishedAt, 'number');

      const chunks = await store.getChunks(stream.id);
      assert.strictEqual(chunks.length, 1);
      assert.deepStrictEqual(chunks[0].data, errorChunk);
    });

    it('should not fail a stream for tool error chunks', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);

      const toolInputError: StreamChunkData['data'] = {
        type: 'tool-input-error',
        toolCallId: 'tool-1',
        toolName: 'search',
        input: { query: 'bad' },
        errorText: 'invalid input',
      };
      const toolOutputError: StreamChunkData['data'] = {
        type: 'tool-output-error',
        toolCallId: 'tool-1',
        errorText: 'tool failed',
      };

      await store.appendChunks([
        createChunk(stream.id, 0, toolInputError),
        createChunk(stream.id, 1, toolOutputError),
      ]);

      const updated = await store.getStream(stream.id);
      assert.ok(updated);
      assert.strictEqual(updated.status, 'running');
      assert.strictEqual(updated.error, null);
      assert.deepStrictEqual(
        (await store.getChunks(stream.id)).map((chunk) => chunk.data),
        [toolInputError, toolOutputError],
      );
    });

    it('should reject missing-stream error chunks without storing chunks', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      await assert.rejects(
        () =>
          store.appendChunks([
            createChunk('missing-stream', 0, {
              type: 'error',
              errorText: 'missing target',
            }),
          ]),
        /foreign key|constraint|not found/i,
      );

      assert.deepStrictEqual(await store.getChunks('missing-stream'), []);
    });

    it('should roll back failed status when atomic append fails', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);
      await store.appendChunks([createChunk(stream.id, 0)]);

      await assert.rejects(
        () =>
          store.appendChunks([
            createChunk(stream.id, 0, {
              type: 'error',
              errorText: 'should roll back',
            }),
          ]),
        /UNIQUE|constraint/i,
      );

      const updated = await store.getStream(stream.id);
      assert.ok(updated);
      assert.strictEqual(updated.status, 'running');
      assert.strictEqual(updated.error, null);
    });
  });

  describe('deleteStream', () => {
    it('should delete stream and cascade to chunks', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream();
      await store.createStream(stream);

      for (let i = 0; i < 5; i++) {
        await store.appendChunks([createChunk(stream.id, i)]);
      }

      await store.deleteStream(stream.id);

      const deleted = await store.getStream(stream.id);
      assert.strictEqual(deleted, undefined);

      const chunks = await store.getChunks(stream.id);
      assert.strictEqual(chunks.length, 0);
    });

    it('should not affect other streams when deleting one', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream1 = createStream();
      const stream2 = createStream();
      await store.createStream(stream1);
      await store.createStream(stream2);

      await store.appendChunks([createChunk(stream1.id, 0)]);
      await store.appendChunks([createChunk(stream2.id, 0)]);

      await store.deleteStream(stream1.id);

      const remaining = await store.getStream(stream2.id);
      assert.ok(remaining);

      const remainingChunks = await store.getChunks(stream2.id);
      assert.strictEqual(remainingChunks.length, 1);
    });
  });

  describe('Full lifecycle', () => {
    it('should handle queued → running → append → complete → cleanup flow', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const stream = createStream();
      await store.createStream(stream);

      await store.updateStreamStatus(stream.id, 'running');

      const running = await store.getStream(stream.id);
      assert.ok(running);
      assert.strictEqual(running.status, 'running');

      const chunkTypes: StreamChunkData['data'][] = [
        { type: 'text-start', id: 'part-1' },
        { type: 'text-delta', id: 'part-1', delta: 'Hello ' },
        { type: 'text-delta', id: 'part-1', delta: 'world' },
        { type: 'text-end', id: 'part-1' },
        { type: 'finish' },
      ];

      for (let i = 0; i < chunkTypes.length; i++) {
        await store.appendChunks([createChunk(stream.id, i, chunkTypes[i])]);
      }

      await store.updateStreamStatus(stream.id, 'completed');

      const updated = await store.getStream(stream.id);
      assert.ok(updated);
      assert.strictEqual(typeof updated.startedAt, 'number');
      assert.strictEqual(typeof updated.finishedAt, 'number');

      const allChunks = await store.getChunks(stream.id);
      assert.strictEqual(allChunks.length, 5);
      assert.deepStrictEqual(allChunks[4].data, { type: 'finish' });

      await store.deleteStream(stream.id);

      const afterCleanup = await store.getChunks(stream.id);
      assert.strictEqual(afterCleanup.length, 0);
    });
  });

  describe('PollingChangeSource', () => {
    it('should propagate non-abort errors from reads.getStreamStatus', async () => {
      let calls = 0;
      const source = new PollingChangeSource({
        reads: {
          async getStreamStatus() {
            calls++;
            if (calls === 1) return 'running';
            throw new TypeError('reads exploded');
          },
        },
        backoff: new Backoff({
          initial: 1,
          multiplier: 1,
          max: 1,
          jitter: { kind: 'none' },
        }),
        statusCheckEvery: 1,
      });
      const ac = new AbortController();
      try {
        const subscription = source.subscribe('s1', ac.signal);
        const iterator = subscription[Symbol.asyncIterator]();
        const first = await iterator.next();
        assert.deepStrictEqual(first.value, { kind: 'tick' });
        await assert.rejects(() => iterator.next(), /reads exploded/);
        assert.deepStrictEqual(await iterator.next(), {
          value: undefined,
          done: true,
        });
      } finally {
        ac.abort();
      }
    });

    it('should wait longer before each poll up to the max, and start again from the first wait when the stream starts running', async (t) => {
      const statuses: StreamStatus[] = [
        'queued',
        'queued',
        'queued',
        'running',
        'running',
        'completed',
      ];
      const idleDelays: number[] = [];
      const source = new PollingChangeSource({
        reads: {
          async getStreamStatus() {
            return statuses.shift();
          },
        },
        backoff: new Backoff({
          initial: 1,
          multiplier: 2,
          max: 4,
          jitter: { kind: 'none' },
        }),
        statusCheckEvery: 1,
        onPoll: (event) => {
          if (event.type === 'idle') idleDelays.push(event.delayMs);
        },
      });

      await Array.fromAsync(source.subscribe('s1', t.signal));

      assert.deepStrictEqual(idleDelays, [1, 2, 4, 1, 2]);
    });

    void it.each([0, -1, 1.5, Number.NaN], (statusCheckEvery) =>
      it(`should throw a RangeError when statusCheckEvery is ${statusCheckEvery}, not a positive integer`, () => {
        const reads = { getStreamStatus: async () => 'running' as const };

        assert.throws(
          () => new PollingChangeSource({ reads, statusCheckEvery }),
          RangeError,
          `statusCheckEvery=${statusCheckEvery}`,
        );
      }),
    );
  });

  describe('StreamManager.register', () => {
    it('should create a queued stream', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);

      const stream = await store.getStream(streamId);
      assert.ok(stream);
      assert.strictEqual(stream.status, 'queued');
      assert.strictEqual(stream.startedAt, null);
    });
  });

  describe('StreamManager.listStreamIds', () => {
    it('returns IDs with status filtering and ordering', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      await store.createStream(
        createStream({
          id: 'manager-stream-queued',
          status: 'queued',
          createdAt: 1,
        }),
      );
      await store.createStream(
        createStream({
          id: 'manager-stream-running-1',
          status: 'running',
          createdAt: 2,
        }),
      );
      await store.createStream(
        createStream({
          id: 'manager-stream-running-2',
          status: 'running',
          createdAt: 3,
        }),
      );

      const all = await streams.listStreamIds();
      const running = await streams.listStreamIds({ status: 'running' });

      assert.deepStrictEqual(all, [
        'manager-stream-queued',
        'manager-stream-running-1',
        'manager-stream-running-2',
      ]);
      assert.deepStrictEqual(running, [
        'manager-stream-running-1',
        'manager-stream-running-2',
      ]);
    });
  });

  describe('StreamManager.watch()', () => {
    it('should throw when stream does not exist', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);

      const readable = streams.watch('non-existent');
      await using reader = streamHarness.reader(readable);
      await assert.rejects(
        () => reader.read(),
        /Stream "non-existent" not found/,
      );
    });

    // Load-bearing: the exact-length assertion here doubles as negative-case
    // coverage for the watch:error-emitted path — only 'failed' streams emit
    // an error chunk, completed streams must not.
    it('should replay all chunks from a completed stream', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);

      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);

      for (let i = 0; i < 5; i++) {
        await store.appendChunks([createChunk(stream.id, i)]);
      }
      await store.updateStreamStatus(stream.id, 'completed');

      const readable = streams.watch(stream.id);
      const received = await Array.fromAsync(readable);

      assert.strictEqual(received.length, 5);
      assert.deepStrictEqual(received[0], textDeltaChunk(0));
      assert.deepStrictEqual(received[4], textDeltaChunk(4));
    });

    it('should catchup then live-tail until stream completes', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);

      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);

      await store.appendChunks([createChunk(stream.id, 0)]);
      await store.appendChunks([createChunk(stream.id, 1)]);

      const readable = streams.watch(stream.id);
      const consume = Array.fromAsync(readable);

      await store.appendChunks([createChunk(stream.id, 2)]);
      await store.appendChunks([createChunk(stream.id, 3)]);
      await store.updateStreamStatus(stream.id, 'completed');

      const received = await consume;

      assert.strictEqual(received.length, 4);
      assert.deepStrictEqual(received[0], textDeltaChunk(0));
      assert.deepStrictEqual(received[3], textDeltaChunk(3));
    });

    it('should emit error chunk before close on terminal failed status', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);

      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);

      await store.appendChunks([createChunk(stream.id, 0)]);

      const readable = streams.watch(stream.id);
      const consume = Array.fromAsync(readable);

      await store.appendChunks([createChunk(stream.id, 1)]);
      await store.updateStreamStatus(stream.id, 'failed', {
        error: 'test error',
      });

      const received = await consume;

      assert.strictEqual(received.length, 3);
      assert.deepStrictEqual(received[0], textDeltaChunk(0));
      assert.deepStrictEqual(received[1], textDeltaChunk(1));
      assert.deepStrictEqual(received[2], {
        type: 'error',
        errorText: 'test error',
      });

      const updated = await store.getStream(stream.id);
      assert.ok(updated);
      assert.strictEqual(updated.error, 'test error');
    });

    it('should emit fallback error chunk when failed stream has no error message', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);

      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);
      await store.updateStreamStatus(stream.id, 'failed', { error: '' });

      const readable = streams.watch(stream.id);
      const received = await Array.fromAsync(readable);

      assert.strictEqual(received.length, 1);
      assert.deepStrictEqual(received[0], {
        type: 'error',
        errorText: 'Stream failed',
      });
    });

    it('should emit error chunk for late-attached watcher on already-failed stream', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);

      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);
      await store.updateStreamStatus(stream.id, 'failed', {
        error: 'boom',
      });

      const readable = streams.watch(stream.id);
      const received = await Array.fromAsync(readable);

      assert.strictEqual(received.length, 1);
      assert.deepStrictEqual(received[0], {
        type: 'error',
        errorText: 'boom',
      });
    });

    // Load-bearing: the exact-length assertion here is the negative-case
    // guard for cancelled streams — they must close silently without an
    // error chunk (only 'failed' status emits).
    it('should close when stream is cancelled', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);

      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);

      await store.appendChunks([createChunk(stream.id, 0)]);
      await store.updateStreamStatus(stream.id, 'cancelled');

      const readable = streams.watch(stream.id);
      const received = await Array.fromAsync(readable);

      assert.strictEqual(received.length, 1);

      const updated = await store.getStream(stream.id);
      assert.ok(updated);
      assert.strictEqual(updated.status, 'cancelled');
      assert.strictEqual(typeof updated.cancelRequestedAt, 'number');
    });

    it('should watch a queued stream that transitions to running then completed', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);

      const stream = createStream({ status: 'queued' });
      await store.createStream(stream);

      const readable = streams.watch(stream.id);
      const consume = Array.fromAsync(readable);

      await store.updateStreamStatus(stream.id, 'running');
      await store.appendChunks([createChunk(stream.id, 0)]);
      await store.appendChunks([createChunk(stream.id, 1)]);
      await store.updateStreamStatus(stream.id, 'completed');

      const received = await consume;

      assert.strictEqual(received.length, 2);
      assert.deepStrictEqual(received[0], textDeltaChunk(0));
      assert.deepStrictEqual(received[1], textDeltaChunk(1));
    });

    it('should close gracefully when stream is deleted during watch', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);
      await store.appendChunks([createChunk(stream.id, 0)]);

      const received: unknown[] = [];
      const readable = streams.watch(stream.id);
      const consume = (async () => {
        for await (const chunk of readable) {
          received.push(chunk);
          if (received.length === 1) {
            await store.deleteStream(stream.id);
          }
        }
      })();

      await consume;
      assert.strictEqual(received.length, 1);
    });

    it('should support live tailing across separate sqlite connections', async () => {
      await using database = await sqlite.database();
      const writerStore = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      using secondConnection = open(database.path);
      const watcherStore = new SqliteStreamStore(
        withStreamTables(secondConnection),
      );

      const streams = makeManager(watcherStore);
      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await writerStore.createStream(stream);
      await writerStore.appendChunks([createChunk(stream.id, 0)]);

      const readable = streams.watch(stream.id);
      const consume = Array.fromAsync(readable);

      await writerStore.appendChunks([createChunk(stream.id, 1)]);
      await writerStore.appendChunks([createChunk(stream.id, 2)]);
      await writerStore.updateStreamStatus(stream.id, 'completed');

      const received = await consume;
      assert.strictEqual(received.length, 3);
      assert.deepStrictEqual(received[0], textDeltaChunk(0));
      assert.deepStrictEqual(received[2], textDeltaChunk(2));
    });

    it('should keep adaptive delays within configured bounds', async (t) => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const pollEvents: PollingTelemetryEvent[] = [];
      const streams = makeManager(store, {
        backoff: new Backoff({
          initial: 10,
          multiplier: 2,
          max: 40,
          jitter: { kind: 'none' },
        }),
        statusCheckEvery: 1,
        onPoll: (event) => {
          pollEvents.push(event);
        },
      });
      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);

      const readable = streams.watch(stream.id);
      const consume = Array.fromAsync(readable);

      const idleCount = () =>
        pollEvents.filter((e) => e.type === 'idle').length;
      await waitFor(() => assert.ok(idleCount() >= 3, 'idleCount >= 3'), {
        signal: t.signal,
        interval: 10,
      });
      await store.appendChunks([createChunk(stream.id, 0)]);
      await waitFor(() => assert.ok(idleCount() >= 5, 'idleCount >= 5'), {
        signal: t.signal,
        interval: 10,
      });
      await store.updateStreamStatus(stream.id, 'completed');
      await consume;

      const idleDelays = pollEvents
        .filter((event) => event.type === 'idle')
        .map((event) => event.delayMs);
      assert.ok(idleDelays.length >= 2);
      assert.ok(idleDelays.every((d) => d >= 10 && d <= 40));
      const max = Math.max(...idleDelays);
      assert.ok(
        max >= 20,
        `expected backoff to ramp past the initial wait; observed delays: ${idleDelays.join(',')}`,
      );
    });

    it('should reset adaptive delays on queued→running transition', async (t) => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const pollEvents: PollingTelemetryEvent[] = [];
      const streams = makeManager(store, {
        backoff: new Backoff({
          initial: 10,
          multiplier: 2,
          max: 40,
          jitter: { kind: 'none' },
        }),
        statusCheckEvery: 1,
        onPoll: (event) => {
          pollEvents.push(event);
        },
      });
      const stream = createStream({ status: 'queued' });
      await store.createStream(stream);

      const readable = streams.watch(stream.id);
      const consume = Array.fromAsync(readable);

      await waitFor(
        () =>
          assert.ok(
            pollEvents.filter((e) => e.type === 'idle').length >= 3,
            'queued idle count >= 3',
          ),
        { signal: t.signal, interval: 10 },
      );
      await store.updateStreamStatus(stream.id, 'running');
      await waitFor(
        () =>
          assert.ok(
            pollEvents.some((e) => e.type === 'poll' && e.status === 'running'),
            'observed running poll',
          ),
        { signal: t.signal, interval: 10 },
      );
      await store.updateStreamStatus(stream.id, 'completed');
      await consume;

      const transitionIndex = pollEvents.findIndex(
        (event) => event.type === 'poll' && event.status === 'running',
      );
      assert.ok(transitionIndex >= 0, 'expected to observe running status');
      const idleAtMaxBeforeTransition = pollEvents
        .slice(0, transitionIndex)
        .some((e) => e.type === 'idle' && e.delayMs >= 40);
      assert.ok(
        idleAtMaxBeforeTransition,
        'expected backoff to have reached cap before running transition',
      );
      const nextIdle = pollEvents
        .slice(transitionIndex + 1)
        .find((event) => event.type === 'idle');
      assert.ok(nextIdle);
      assert.strictEqual(nextIdle.type, 'idle');
      assert.ok(
        nextIdle.delayMs <= 20,
        `expected reset after running transition (delay ≤ initial*multiplier=20); got ${nextIdle.delayMs}`,
      );
    });

    it('should page chunk reads and preserve ordering for large completed streams', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const watchEvents: StreamWatchTelemetryEvent[] = [];
      const streams = makeManager(store, {
        backoff: new Backoff({
          initial: 5,
          multiplier: 2,
          max: 5,
          jitter: { kind: 'none' },
        }),
        statusCheckEvery: 1,
        chunkPageSize: 32,
        onWatchEvent: (event) => {
          watchEvents.push(event);
        },
      });
      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);

      const totalChunks = 300;
      const chunks = Array.from({ length: totalChunks }, (_, idx) =>
        createChunk(stream.id, idx),
      );
      await store.appendChunks(chunks);
      await store.updateStreamStatus(stream.id, 'completed');

      const readable = streams.watch(stream.id);
      const received = await Array.fromAsync(readable);

      assert.strictEqual(received.length, totalChunks);
      assert.deepStrictEqual(received[0], textDeltaChunk(0));
      assert.deepStrictEqual(
        received[totalChunks - 1],
        textDeltaChunk(totalChunks - 1),
      );

      const chunkBatches = watchEvents.filter(
        (event) => event.type === 'watch:chunks',
      );
      assert.ok(
        chunkBatches.length >= 2,
        `expected multiple chunk batches with page size 32, got ${chunkBatches.length}`,
      );
    });
  });

  describe('StreamManager.watch() detach is passive', () => {
    it('should NOT change stream status when reader detaches', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);

      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);

      await store.appendChunks([createChunk(stream.id, 0)]);

      const readable = streams.watch(stream.id);
      const reader = readable.getReader();

      const first = await reader.read();
      assert.ok(!first.done);

      await reader.cancel();

      const updated = await store.getStream(stream.id);
      assert.ok(updated);
      assert.strictEqual(updated.status, 'running');
    });
  });

  describe('StreamManager.cancel()', () => {
    it('should set stream status to cancelled', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);

      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);

      await streams.cancel(stream.id);

      const updated = await store.getStream(stream.id);
      assert.ok(updated);
      assert.strictEqual(updated.status, 'cancelled');
      assert.strictEqual(typeof updated.cancelRequestedAt, 'number');
    });

    it('should cause watcher to close after cancel', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);

      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);

      await store.appendChunks([createChunk(stream.id, 0)]);

      const readable = streams.watch(stream.id);
      const consume = Array.fromAsync(readable);

      await store.appendChunks([createChunk(stream.id, 1)]);
      await streams.cancel(stream.id);

      const received = await consume;

      assert.strictEqual(received.length, 2);

      const updated = await store.getStream(stream.id);
      assert.ok(updated);
      assert.strictEqual(updated.status, 'cancelled');
    });

    it('should not let completion overwrite a cancellation that committed first', async (t) => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const watcherSleeping: PromiseWithResolvers<void> =
        Promise.withResolvers();
      const streams = makeManager(store, {
        backoff: new Backoff({
          initial: 1_000,
          multiplier: 2,
          max: 1_000,
          jitter: { kind: 'none' },
        }),
        statusCheckEvery: 1,
        onPoll: (event) => {
          if (event.type === 'idle') watcherSleeping.resolve();
        },
      });
      const streamId = crypto.randomUUID();
      await streams.register(streamId);
      const sourceCancelled: PromiseWithResolvers<void> =
        Promise.withResolvers();
      const persist = streams.persist(
        new ReadableStream<UIMessageChunk>({
          cancel() {
            sourceCancelled.resolve();
          },
        }),
        streamId,
      );
      await waitForStatus(t, store, streamId, 'running');
      await watcherSleeping.promise;

      await streams.cancel(streamId);
      await sourceCancelled.promise;
      await persist;
      await store.updateStreamStatus(streamId, 'completed');
      await store.updateStreamStatus(streamId, 'failed', {
        error: 'late failure',
      });
      await store.updateStreamStatus(streamId, 'queued');
      await store.appendChunks([
        {
          streamId,
          seq: 0,
          data: { type: 'error', errorText: 'late error chunk' },
          createdAt: AT,
        },
      ]);

      assert.strictEqual(await store.getStreamStatus(streamId), 'cancelled');
    });
  });

  describe('Failure-mode coverage', () => {
    it('should continue watch loop when onWatchEvent callback throws', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store, {
        onWatchEvent: () => {
          throw new Error('telemetry exploded');
        },
      });
      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);
      await store.appendChunks([
        createChunk(stream.id, 0),
        createChunk(stream.id, 1),
      ]);
      await store.updateStreamStatus(stream.id, 'completed');

      const received = await Array.fromAsync(streams.watch(stream.id));

      assert.strictEqual(received.length, 2);
    });

    it('should await source cleanup when reader cancels watch', async (t) => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const slowSource = new TestChangeSource();
      const cleanupHeld = new Latch();
      slowSource.cleanupHeld = cleanupHeld;
      const streams = new StreamManager({
        store,
        changeSource: slowSource,
      });
      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);

      const reader = streams.watch(stream.id).getReader();
      const readPromise = reader.read();
      await waitFor(() => assert.strictEqual(slowSource.subscribeCount, 1), {
        signal: t.signal,
        interval: 1,
      });

      await using clock = new TestClock(t, AT);
      let cancelled = false;
      const cancelling = reader.cancel().then(() => {
        cancelled = true;
      });
      await untilAborted(slowSource.cleanupStarted.wait(), t.signal);
      await clock.tick(0);
      const cancelledBeforeCleanup = cancelled;
      cleanupHeld.open();
      await cancelling;
      await readPromise.catch(() => undefined);

      assert.strictEqual(
        cancelledBeforeCleanup,
        false,
        'cancel should await the cleanup',
      );
      assert.strictEqual(slowSource.cleanupCount, 1);
    });

    it('should run source cleanup when iterator throws mid-stream', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const faultySource = new TestChangeSource();
      faultySource.throwAfterFirstYield = true;
      const streams = new StreamManager({
        store,
        changeSource: faultySource,
      });
      const stream = createStream({
        status: 'running',
        startedAt: AT,
      });
      await store.createStream(stream);

      const readable = streams.watch(stream.id);
      const consume = Array.fromAsync(readable);

      await assert.rejects(() => consume, /mid-stream failure/);

      assert.strictEqual(
        faultySource.cleanupCount,
        1,
        'iterator finally must run when generator throws',
      );
    });

    it('should not mask persist success when cancel watcher source throws', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const faultySource = new TestChangeSource();
      faultySource.throwOnSubscribe = true;
      const streams = new StreamManager({
        store,
        changeSource: faultySource,
      });
      const streamId = crypto.randomUUID();
      await streams.register(streamId);

      const source = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'text-start', id: 'p1' });
          controller.enqueue({
            type: 'text-delta',
            id: 'p1',
            delta: 'hello',
          });
          controller.close();
        },
      });

      await streams.persist(source, streamId);

      const final = await store.getStream(streamId);
      assert.ok(final);
      assert.strictEqual(final.status, 'completed');
    });
  });

  describe('StreamManager.persist() source settlement', () => {
    it('resolves only after a cancelled source has finished cancelling', async (t) => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);
      const events: string[] = [];
      const cancelStarted = new Latch();
      const cancelHeld = new Latch();
      const source = new ReadableStream<UIMessageChunk>({
        start(controller) {
          controller.enqueue({ type: 'text-start', id: 'part-1' });
        },
        async cancel() {
          cancelStarted.open();
          await cancelHeld.wait();
          events.push('source cancel settled');
        },
      });

      const persisted = streams
        .persist(source, streamId)
        .then(() => events.push('persist resolved'));
      await waitForStatus(t, store, streamId, 'running');
      await streams.cancel(streamId);
      await untilAborted(cancelStarted.wait(), t.signal);
      await using clock = new TestClock(t, AT);
      await clock.tick(0);
      cancelHeld.open();
      await persisted;

      assert.deepStrictEqual(events, [
        'source cancel settled',
        'persist resolved',
      ]);
    });

    it('rejects only after the source cancelled by a store failure has finished cancelling', async (t) => {
      await using database = await sqlite.database();
      const store = new FlakyFlushStore(withStreamTables(database.connection));
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);
      const events: string[] = [];
      const cancelStarted = new Latch();
      const cancelHeld = new Latch();
      const source = new ReadableStream<UIMessageChunk>({
        start(controller) {
          controller.enqueue({ type: 'text-start', id: 'part-1' });
        },
        async cancel() {
          cancelStarted.open();
          await cancelHeld.wait();
          events.push('source cancel settled');
        },
      });

      const rejected = assert
        .rejects(streams.persist(source, streamId), {
          message: 'flush failed once',
        })
        .then(() => events.push('persist rejected'));
      await untilAborted(cancelStarted.wait(), t.signal);
      await using clock = new TestClock(t, AT);
      await clock.tick(0);
      cancelHeld.open();
      await rejected;

      assert.deepStrictEqual(events, [
        'source cancel settled',
        'persist rejected',
      ]);
    });

    it('fails the stream with the error of a source that errors, and rejects with it', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);
      const sourceError = new Error('model stream broke');
      const source = new ReadableStream<UIMessageChunk>({
        start(controller) {
          controller.enqueue({ type: 'text-start', id: 'part-1' });
        },
        pull(controller) {
          controller.error(sourceError);
        },
      });

      const rejection = await streams.persist(source, streamId).then(
        () => 'resolved',
        (error: unknown) => error,
      );

      const stored = await store.getStream(streamId);
      assert.deepStrictEqual(
        {
          rejection,
          status: stored?.status,
          error: stored?.error,
          chunks: (await store.getChunks(streamId)).map(({ data }) => data),
        },
        {
          rejection: sourceError,
          status: 'failed',
          error: 'model stream broke',
          chunks: [{ type: 'text-start', id: 'part-1' }],
        },
      );
      assert.strictEqual(rejection, sourceError);
    });

    it('cancels the stream of a source that sends an abort chunk and then errors with an AbortError, and resolves', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);
      const source = new ReadableStream<UIMessageChunk>({
        start(controller) {
          controller.enqueue({ type: 'text-start', id: 'part-1' });
          controller.enqueue({ type: 'abort' });
        },
        pull(controller) {
          controller.error(
            new DOMException('This operation was aborted', 'AbortError'),
          );
        },
      });

      const outcome = await streams.persist(source, streamId).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );

      const stored = await store.getStream(streamId);
      assert.deepStrictEqual(
        {
          outcome,
          status: stored?.status,
          error: stored?.error,
          chunks: (await store.getChunks(streamId)).map(({ data }) => data),
        },
        {
          outcome: { result: { streamId } },
          status: 'cancelled',
          error: null,
          chunks: [{ type: 'text-start', id: 'part-1' }, { type: 'abort' }],
        },
      );
    });

    it('cancels the stream of a source that errors with an AbortError without an abort chunk, and resolves', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);
      const source = new ReadableStream<UIMessageChunk>({
        start(controller) {
          controller.enqueue({ type: 'text-start', id: 'part-1' });
        },
        pull(controller) {
          controller.error(
            new DOMException('This operation was aborted', 'AbortError'),
          );
        },
      });

      const outcome = await streams.persist(source, streamId).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );

      const stored = await store.getStream(streamId);
      assert.deepStrictEqual(
        {
          outcome,
          status: stored?.status,
          error: stored?.error,
          chunks: (await store.getChunks(streamId)).map(({ data }) => data),
        },
        {
          outcome: { result: { streamId } },
          status: 'cancelled',
          error: null,
          chunks: [{ type: 'text-start', id: 'part-1' }],
        },
      );
    });

    it('fails the stream of a source whose error only says aborted, such as a store transaction error, and rejects with it', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);
      const sourceError = new Error(
        'current transaction is aborted, commands ignored until end of transaction block',
      );
      const source = new ReadableStream<UIMessageChunk>({
        start(controller) {
          controller.enqueue({ type: 'text-start', id: 'part-1' });
        },
        pull(controller) {
          controller.error(sourceError);
        },
      });

      const outcome = await streams.persist(source, streamId).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );

      const stored = await store.getStream(streamId);
      assert.deepStrictEqual(
        { outcome, status: stored?.status, error: stored?.error },
        {
          outcome: { error: sourceError },
          status: 'failed',
          error: sourceError.message,
        },
      );
      assert.ok('error' in outcome);
      assert.strictEqual(outcome.error, sourceError);
    });

    it('fails the stream of a source that errors with an AbortError when its chunks then fail to store, and rejects with the store error', async (t) => {
      const store = new HeldAppendStore(withStreamTables(open(':memory:')));
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);
      const aborted = new Latch();
      let pulls = 0;
      const source = new ReadableStream<UIMessageChunk>(
        {
          async pull(controller) {
            if (pulls++ === 0) {
              controller.enqueue({ type: 'text-start', id: 'part-1' });
              return;
            }
            await store.entered(0);
            controller.error(
              new DOMException('This operation was aborted', 'AbortError'),
            );
            aborted.open();
          },
        },
        { highWaterMark: 0 },
      );
      const storeError = new Error('store down');

      const persisted = streams.persist(source, streamId).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
      try {
        await untilAborted(aborted.wait(), t.signal);
        await using clock = new TestClock(t, AT);
        await clock.tick(0);
        store.release(0, storeError);
        const outcome = await persisted;

        const stored = await store.getStream(streamId);
        assert.deepStrictEqual(
          {
            outcome,
            status: stored?.status,
            error: stored?.error,
            chunks: await store.getChunks(streamId),
          },
          {
            outcome: { error: storeError },
            status: 'failed',
            error: 'store down',
            chunks: [],
          },
        );
      } finally {
        store.release(0);
        await persisted;
        store.close();
      }
    });
  });

  describe('StreamManager.persist() onCancelDetected', () => {
    it('should invoke onCancelDetected exactly once when cancelled', async (t) => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);

      const source = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'text-start', id: 'part-1' });
          controller.enqueue({
            type: 'text-delta',
            id: 'part-1',
            delta: 'hello',
          });
        },
      });

      const calls: { streamId: string; latencyMs: number | null }[] = [];
      const persistPromise = streams.persist(source, streamId, {
        onCancelDetected: (info) => {
          calls.push(info);
        },
      });

      await waitForStatus(t, store, streamId, 'running');
      void streams.cancel(streamId);

      await persistPromise;

      assert.strictEqual(
        calls.length,
        1,
        'onCancelDetected should be called exactly once',
      );
      assert.strictEqual(calls[0].streamId, streamId);
      assert.strictEqual(typeof calls[0].latencyMs, 'number');
    });

    it('should recover after a transient source failure and detect remote cancellation', async (t) => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const changeSource = new FailFirstThenPollingChangeSource(store);
      const workerStreams = new StreamManager({ store, changeSource });
      const controllingStreams = makeManager(store);
      const streamId = crypto.randomUUID();
      await workerStreams.register(streamId);

      using source = streamHarness.source<UIMessageChunk>();
      let cancellationDetections = 0;
      const persist = workerStreams.persist(source.stream, streamId, {
        onCancelDetected: () => {
          cancellationDetections++;
        },
      });
      try {
        await waitForStatus(t, store, streamId, 'running');
        await untilAborted(changeSource.firstFailure.wait(), t.signal);
        await controllingStreams.cancel(streamId);
        await untilAborted(persist, t.signal);
        assert.ok(changeSource.attempts >= 1);
        assert.strictEqual(cancellationDetections, 1);
      } finally {
        source[Symbol.dispose]();
        await persist;
      }
    });

    it('should abort persistence when cancellation telemetry cannot read the stream', async (t) => {
      const store = new FailNextStreamReadStore(
        withStreamTables(open(':memory:')),
      );
      try {
        const streams = makeManager(store);
        const streamId = crypto.randomUUID();
        await streams.register(streamId);

        using source = streamHarness.source<UIMessageChunk>();
        const detections: { streamId: string; latencyMs: number | null }[] = [];
        const persist = streams.persist(source.stream, streamId, {
          onCancelDetected: (info) => {
            detections.push(info);
          },
        });
        await using cleanup = new AsyncDisposableStack();
        cleanup.defer(async () => {
          await persist.catch(() => undefined);
        });
        cleanup.defer(() => streams.cancel(streamId));
        cleanup.defer(() => source[Symbol.dispose]());

        await waitForStatus(t, store, streamId, 'running');
        store.failNextStreamRead();

        let cancelError: unknown;
        try {
          await streams.cancel(streamId);
        } catch (error) {
          cancelError = error;
        }
        assert.strictEqual(cancelError, undefined);
        await untilAborted(persist, t.signal);
        // The latency comes from the read that fails: a read that worked gives a number.
        assert.deepStrictEqual(detections, [{ streamId, latencyMs: null }]);
        assert.strictEqual(await store.getStreamStatus(streamId), 'cancelled');
      } finally {
        store.close();
      }
    });

    it('should back off repeated cancellation-source failures and stop retrying on disposal', async (t) => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const changeSource = new AlwaysFailingChangeSource();
      const streams = new StreamManager({ store, changeSource });
      const streamId = crypto.randomUUID();
      await streams.register(streamId);

      {
        await using watcher = streams.monitorCancellation(streamId, () => {});

        await untilAborted(changeSource.attempted(4), t.signal);
        const [, , third, fourth] = changeSource.attemptTimes;
        assert.ok(
          fourth - third >= 120,
          `adaptive delay prevents a fixed-rate retry loop, waited ${fourth - third} ms`,
        );
      }
      const attemptsAtDisposal = changeSource.attemptTimes.length;

      // The four waits before a fifth attempt last longer together than the one
      // wait that was pending at the disposal.
      const laterSource = new AlwaysFailingChangeSource();
      const laterStreams = new StreamManager({
        store,
        changeSource: laterSource,
      });
      await using later = laterStreams.monitorCancellation(streamId, () => {});
      await untilAborted(laterSource.attempted(5), t.signal);
      assert.strictEqual(changeSource.attemptTimes.length, attemptsAtDisposal);
    });

    it('should preserve reconnect backoff when a failing source yields its initial tick', async (t) => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const changeSource = new YieldThenFailChangeSource();
      const streams = new StreamManager({ store, changeSource });
      const streamId = crypto.randomUUID();
      await streams.register(streamId);

      await using watcher = streams.monitorCancellation(streamId, () => {});

      await untilAborted(changeSource.attempted(4), t.signal);
      const [, , third, fourth] = changeSource.attemptTimes;
      assert.ok(
        fourth - third >= 120,
        `an initial tick cannot reset reconnect backoff, waited ${fourth - third} ms`,
      );
    });

    it('should not fail persist when onCancelDetected throws', async (t) => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);

      const source = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'text-start', id: 'part-1' });
          controller.enqueue({
            type: 'text-delta',
            id: 'part-1',
            delta: 'hello',
          });
        },
      });

      const persistPromise = streams.persist(source, streamId, {
        onCancelDetected: () => {
          throw new Error('callback exploded');
        },
      });

      await waitForStatus(t, store, streamId, 'running');
      void streams.cancel(streamId);

      await persistPromise;

      const stream = await store.getStream(streamId);
      assert.ok(stream);
      assert.strictEqual(stream.status, 'cancelled');
    });

    it('should work unchanged when no onCancelDetected is provided', async (t) => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);

      const source = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'text-start', id: 'part-1' });
          controller.enqueue({
            type: 'text-delta',
            id: 'part-1',
            delta: 'hello',
          });
        },
      });

      const persistPromise = streams.persist(source, streamId);

      await waitForStatus(t, store, streamId, 'running');
      void streams.cancel(streamId);

      await persistPromise;

      const stream = await store.getStream(streamId);
      assert.ok(stream);
      assert.strictEqual(stream.status, 'cancelled');
    });
  });

  describe('StreamManager.persist() onCancelDetected and its own terminal write', () => {
    it('does not report a cancel for a source that ends by an abort chunk when nobody cancelled', async (t) => {
      await using database = await sqlite.database();
      const store = new LateStatusWriteAckStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);
      using source = streamHarness.source<UIMessageChunk>();
      source.enqueue({ type: 'text-start', id: 'part-1' });

      const detected: string[] = [];
      const persisted = streams.persist(source.stream, streamId, {
        onCancelDetected: (info) => {
          detected.push(info.streamId);
        },
      });
      await waitForStatus(t, store, streamId, 'running');
      source.enqueue({ type: 'abort' });
      source.close();
      await untilAborted(persisted, t.signal);

      assert.deepStrictEqual(
        { detected, status: await store.getStreamStatus(streamId) },
        { detected: [], status: 'cancelled' },
      );
    });

    it('does not report a cancel for a source that errors with an AbortError when nobody cancelled', async (t) => {
      await using database = await sqlite.database();
      const store = new LateStatusWriteAckStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);
      using source = streamHarness.source<UIMessageChunk>();
      source.enqueue({ type: 'text-start', id: 'part-1' });

      const detected: string[] = [];
      const persisted = streams.persist(source.stream, streamId, {
        onCancelDetected: (info) => {
          detected.push(info.streamId);
        },
      });
      await waitForStatus(t, store, streamId, 'running');
      source.enqueue({ type: 'abort' });
      source.error(
        new DOMException('This operation was aborted', 'AbortError'),
      );
      await untilAborted(persisted, t.signal);

      assert.deepStrictEqual(
        { detected, status: await store.getStreamStatus(streamId) },
        { detected: [], status: 'cancelled' },
      );
    });

    it('reports a cancel requested by another writer while the source runs exactly once', async (t) => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const workerStreams = makeManager(store);
      const controllingStreams = makeManager(store);
      const streamId = crypto.randomUUID();
      await workerStreams.register(streamId);
      using source = streamHarness.source<UIMessageChunk>();
      source.enqueue({ type: 'text-start', id: 'part-1' });

      const detected: string[] = [];
      const persisted = workerStreams.persist(source.stream, streamId, {
        onCancelDetected: (info) => {
          detected.push(info.streamId);
        },
      });
      await waitForStatus(t, store, streamId, 'running');
      await controllingStreams.cancel(streamId);
      await untilAborted(persisted, t.signal);

      assert.deepStrictEqual(
        { detected, status: await store.getStreamStatus(streamId) },
        { detected: [streamId], status: 'cancelled' },
      );
    });

    it('does not report a cancel that lands after the source has ended, and the cancel wins over the terminal write of persist', async (t) => {
      await using database = await sqlite.database();
      const store = new HeldStatusReadStore(
        withStreamTables(database.connection),
      );
      const observer = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const workerStreams = makeManager(store);
      const controllingStreams = makeManager(observer);
      const streamId = crypto.randomUUID();
      await workerStreams.register(streamId);
      using source = streamHarness.source<UIMessageChunk>();
      source.enqueue({ type: 'text-start', id: 'part-1' });

      const detected: string[] = [];
      const persisted = workerStreams.persist(source.stream, streamId, {
        onCancelDetected: (info) => {
          detected.push(info.streamId);
        },
      });
      try {
        await waitForStatus(t, observer, streamId, 'running');
        await untilAborted(store.readHeld(), t.signal);
        source.close();
        // The source's end reaches persist within microtasks; no store
        // operation tells the test that persist has left its drain.
        await using clock = new TestClock(t, AT);
        await clock.tick(0);
        await controllingStreams.cancel(streamId);
      } finally {
        store.releaseStatusReads();
      }
      await untilAborted(persisted, t.signal);

      assert.deepStrictEqual(
        { detected, status: await observer.getStreamStatus(streamId) },
        { detected: [], status: 'cancelled' },
      );
    });

    it('reports a stream deleted while the source runs as a cancel once, and resolves once the host aborts its source', async (t) => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const workerStreams = makeManager(store);
      const controllingStreams = makeManager(store);
      const streamId = crypto.randomUUID();
      await workerStreams.register(streamId);
      const host = new AbortController();
      const hostAborted = once(host.signal, 'abort');
      const source = new ReadableStream<UIMessageChunk>({
        start(controller) {
          controller.enqueue({ type: 'text-start', id: 'part-1' });
        },
        async cancel() {
          await hostAborted;
        },
      });

      const detected: string[] = [];
      const persisted = workerStreams.persist(source, streamId, {
        onCancelDetected: (info) => {
          detected.push(info.streamId);
          host.abort();
        },
      });
      await waitForStatus(t, store, streamId, 'running');
      await controllingStreams.cleanup(streamId);
      const outcome = await untilAborted(
        persisted.then(
          (result) => ({ result }),
          (error: unknown) => ({ error }),
        ),
        t.signal,
      );

      assert.deepStrictEqual(
        { detected, outcome },
        { detected: [streamId], outcome: { result: { streamId } } },
      );
    });
  });

  describe('StreamManager.persist() error chunks', () => {
    it('should fail the stream when a top-level error chunk is persisted', async (t) => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);

      const errorText = 'model stream failed';
      const source = simulateReadableStream<UIMessageChunk>({
        chunks: [
          { type: 'text-start', id: 'part-1' },
          { type: 'text-delta', id: 'part-1', delta: 'before' },
          { type: 'error', errorText },
          { type: 'finish' },
        ],
        initialDelayInMs: null,
        chunkDelayInMs: 25,
      });

      const persistPromise = streams.persist(source, streamId);

      await waitForStatus(t, store, streamId, 'failed');
      await persistPromise;

      const updated = await store.getStream(streamId);
      assert.ok(updated);
      assert.strictEqual(updated.status, 'failed');
      assert.strictEqual(updated.error, errorText);

      const chunks = await store.getChunks(streamId);
      assert.deepStrictEqual(
        chunks.map((chunk) => chunk.data),
        [
          { type: 'text-start', id: 'part-1' },
          { type: 'text-delta', id: 'part-1', delta: 'before' },
          { type: 'error', errorText },
          { type: 'finish' },
        ],
      );
    });

    it('should not fail the stream for tool error chunks', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);

      const source = simulateReadableStream<UIMessageChunk>({
        chunks: [
          {
            type: 'tool-input-error',
            toolCallId: 'tool-1',
            toolName: 'search',
            input: { query: 'bad' },
            errorText: 'invalid input',
          },
          {
            type: 'tool-output-error',
            toolCallId: 'tool-1',
            errorText: 'tool failed',
          },
          { type: 'finish' },
        ],
        initialDelayInMs: null,
        chunkDelayInMs: null,
      });

      await streams.persist(source, streamId);

      const updated = await store.getStream(streamId);
      assert.ok(updated);
      assert.strictEqual(updated.status, 'completed');
      assert.strictEqual(updated.error, null);

      const chunks = await store.getChunks(streamId);
      assert.deepStrictEqual(
        chunks.map((chunk) => chunk.data),
        [
          {
            type: 'tool-input-error',
            toolCallId: 'tool-1',
            toolName: 'search',
            input: { query: 'bad' },
            errorText: 'invalid input',
          },
          {
            type: 'tool-output-error',
            toolCallId: 'tool-1',
            errorText: 'tool failed',
          },
          { type: 'finish' },
        ],
      );
    });
  });

  describe('StreamManager.persist() terminal state guard', () => {
    it('should return early without changing status when stream is cancelled', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const stream = createStream({
        status: 'cancelled',
        startedAt: AT,
        finishedAt: AT,
        cancelRequestedAt: AT,
      });
      await store.createStream(stream);

      const dummy = new ReadableStream({
        start(c) {
          c.close();
        },
      });
      const result = await streams.persist(dummy, stream.id);

      assert.strictEqual(result.streamId, stream.id);
      const after = await store.getStream(stream.id);
      assert.ok(after);
      assert.strictEqual(after.status, 'cancelled');
    });

    it('should return early without changing status when stream is completed', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const stream = createStream({
        status: 'completed',
        startedAt: AT,
        finishedAt: AT,
      });
      await store.createStream(stream);

      const dummy = new ReadableStream({
        start(c) {
          c.close();
        },
      });
      const result = await streams.persist(dummy, stream.id);

      assert.strictEqual(result.streamId, stream.id);
      const after = await store.getStream(stream.id);
      assert.ok(after);
      assert.strictEqual(after.status, 'completed');
    });

    it('should return early without changing status when stream is failed', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const stream = createStream({
        status: 'failed',
        startedAt: AT,
        finishedAt: AT,
        error: 'previous error',
      });
      await store.createStream(stream);

      const dummy = new ReadableStream({
        start(c) {
          c.close();
        },
      });
      const result = await streams.persist(dummy, stream.id);

      assert.strictEqual(result.streamId, stream.id);
      const after = await store.getStream(stream.id);
      assert.ok(after);
      assert.strictEqual(after.status, 'failed');
      assert.strictEqual(after.error, 'previous error');
    });

    it('should not wait for full cancel polling interval when stream finishes quickly', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store, {
        backoff: new Backoff({
          initial: 600_000,
          multiplier: 2,
          max: 600_000,
          jitter: { kind: 'none' },
        }),
        statusCheckEvery: 1,
      });
      const streamId = crypto.randomUUID();
      await streams.register(streamId);

      const dummy = new ReadableStream({
        start(c) {
          c.close();
        },
      });

      // The 600 s cancel poll outlives the 240 s test timeout: a persist that
      // waits for the poll sleep fails the test.
      await streams.persist(dummy, streamId);
    });
  });

  describe('StreamManager.cleanup', () => {
    it('should delete stream and all chunks', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();
      await streams.register(streamId);

      await store.appendChunks([createChunk(streamId, 0)]);
      await store.appendChunks([createChunk(streamId, 1)]);

      await streams.cleanup(streamId);

      const deleted = await store.getStream(streamId);
      assert.strictEqual(deleted, undefined);
      const chunks = await store.getChunks(streamId);
      assert.strictEqual(chunks.length, 0);
    });
  });

  describe('StreamManager.reopen()', () => {
    it('should reopen a completed stream as queued with no old chunks', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();

      await streams.register(streamId);
      await store.updateStreamStatus(streamId, 'running');
      await store.appendChunks([
        createChunk(streamId, 0),
        createChunk(streamId, 1),
      ]);
      await store.updateStreamStatus(streamId, 'completed');

      const result = await streams.reopen(streamId);

      assert.strictEqual(result.created, true);
      assert.strictEqual(result.stream.status, 'queued');
      assert.strictEqual(result.stream.startedAt, null);
      assert.strictEqual(result.stream.finishedAt, null);
      assert.strictEqual(result.stream.error, null);

      const chunks = await store.getChunks(streamId);
      assert.strictEqual(chunks.length, 0);
    });

    it('should reopen a failed stream', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();

      await streams.register(streamId);
      await store.updateStreamStatus(streamId, 'running');
      await store.appendChunks([createChunk(streamId, 0)]);
      await store.updateStreamStatus(streamId, 'failed', {
        error: 'API timeout',
      });

      const result = await streams.reopen(streamId);

      assert.strictEqual(result.created, true);
      assert.strictEqual(result.stream.status, 'queued');
      assert.strictEqual(result.stream.error, null);

      const chunks = await store.getChunks(streamId);
      assert.strictEqual(chunks.length, 0);
    });

    it('should reopen a cancelled stream', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();

      await streams.register(streamId);
      await store.updateStreamStatus(streamId, 'cancelled');

      const result = await streams.reopen(streamId);

      assert.strictEqual(result.created, true);
      assert.strictEqual(result.stream.status, 'queued');
      assert.strictEqual(result.stream.cancelRequestedAt, null);
    });

    it('should throw when trying to reopen a running stream', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();

      await streams.register(streamId);
      await store.updateStreamStatus(streamId, 'running');

      await assert.rejects(
        () => streams.reopen(streamId),
        /Cannot reopen stream .* with status "running"/,
      );

      const unchanged = await store.getStream(streamId);
      assert.ok(unchanged);
      assert.strictEqual(unchanged.status, 'running');
    });

    it('should throw when trying to reopen a queued stream', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();

      await streams.register(streamId);

      await assert.rejects(
        () => streams.reopen(streamId),
        /Cannot reopen stream .* with status "queued"/,
      );
    });

    it('should throw for a non-existent stream', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();

      await assert.rejects(
        () => streams.reopen(streamId),
        /Stream .* not found/,
      );
    });

    it('should throw on double reopen (second call sees queued status)', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();

      await streams.register(streamId);
      await store.updateStreamStatus(streamId, 'running');
      await store.updateStreamStatus(streamId, 'completed');

      await streams.reopen(streamId);

      await assert.rejects(
        () => streams.reopen(streamId),
        /Cannot reopen stream .* with status "queued"/,
      );
    });

    it('should allow persist() after reopen()', async () => {
      await using database = await sqlite.database();
      const store = new SqliteStreamStore(
        withStreamTables(database.connection),
      );
      const streams = makeManager(store);
      const streamId = crypto.randomUUID();

      await streams.register(streamId);
      await store.updateStreamStatus(streamId, 'running');
      await store.appendChunks([createChunk(streamId, 0)]);
      await store.updateStreamStatus(streamId, 'completed');

      await streams.reopen(streamId);

      const newStream = new ReadableStream({
        start(controller) {
          controller.enqueue({
            type: 'text-start',
            id: 'new-part',
          });
          controller.enqueue({
            type: 'text-delta',
            id: 'new-part',
            delta: 'reopened content',
          });
          controller.enqueue({
            type: 'text-end',
            id: 'new-part',
          });
          controller.close();
        },
      });

      await streams.persist(newStream, streamId);

      const after = await store.getStream(streamId);
      assert.ok(after);
      assert.strictEqual(after.status, 'completed');

      const chunks = await store.getChunks(streamId);
      assert.ok(chunks.length >= 3);
      assert.deepStrictEqual(chunks[0].data, {
        type: 'text-start',
        id: 'new-part',
      });
    });
  });
});
