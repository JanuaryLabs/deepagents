import type { PostgresDatabaseTransaction } from '@zukhruf/database/postgres';

import type { StoreCall } from '../store/context-store.ts';
import type { Engine, Engines } from '../store/engines.ts';
import { PostgresStreamDriver } from './drivers/postgres-stream-driver.ts';
import { SqliteStreamDriver } from './drivers/sqlite-stream-driver.ts';
import type {
  Signal,
  StreamDriver,
  StreamTransition,
} from './drivers/stream-driver.ts';
import { toStreamPart } from './rows.ts';
import {
  type ListStreamIdsOptions,
  type StreamChunkData,
  type StreamData,
  type StreamStatus,
  type StreamUpdateResult,
  type StreamUpdater,
  collectStreamFailures,
} from './stream-data.ts';

/** The engines that a stream store runs on. */
type StreamEngine = Exclude<Engine, 'sqlserver'>;

const drivers: {
  readonly [E in StreamEngine]: (database: Engines[E]) => StreamDriver;
} = {
  sqlite: (database) => new SqliteStreamDriver(database),
  postgres: (database) => new PostgresStreamDriver(database, database.schema),
};

/** A stream that nobody has claimed yet. */
function queuedStream(streamId: string): StreamData {
  return {
    id: streamId,
    status: 'queued',
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    cancelRequestedAt: null,
    error: null,
  };
}

/** What a stream gets when it moves to `status`, and the statuses it may move from: an ended stream stays. */
function transitionTo(status: StreamStatus, error?: string): StreamTransition {
  const now = Date.now();
  switch (status) {
    case 'queued':
      return { from: ['queued'], update: { status } };
    case 'running':
      return { from: ['queued'], update: { status, startedAt: now } };
    case 'completed':
      return {
        from: ['queued', 'running'],
        update: { status, finishedAt: now },
      };
    case 'failed':
      return {
        from: ['queued', 'running'],
        update: { status, finishedAt: now, error: error ?? null },
      };
    case 'cancelled':
      return {
        from: ['queued', 'running'],
        update: { status, cancelRequestedAt: now, finishedAt: now },
      };
  }
}

/**
 * The streams of agents, with their chunks, in SQLite or Postgres.
 *
 * The host builds the database and closes its connection. Before its first
 * statement the store makes its tables in it and keeps their rows, or only
 * checks them (`SchemaDriftError`) when the database was built with
 * `migrate: false`. On Postgres its triggers wake a
 * `PostgresNotifyChangeSource`. On SQLite each verb has run its SQL when its
 * call returns, so a host can call it inside a transaction of the connection.
 * Before a raw `BEGIN`, call `provision()`: the store does not see a `ROLLBACK`
 * undo its tables, and does not make them again. `database.transaction` needs
 * no such call. A raw transaction that writes starts with `BEGIN IMMEDIATE`:
 * `updateStream` and `reopenStream` read before they write, so as the first
 * verb of a deferred `BEGIN` they do not wait for another writer, but fail at
 * once with `database is locked`.
 */
export class StreamStore<E extends StreamEngine = StreamEngine> {
  /** The engine of its database: `bind` is there on 'postgres' alone. */
  readonly engine: E;
  readonly #database: Engines[E] & { readonly engine: E };
  #driver: StreamDriver;

  /** Runs no query. */
  constructor(database: Engines[E] & { readonly engine: E }) {
    this.engine = database.engine;
    this.#database = database;
    this.#driver = drivers[database.engine](database);
  }

  /**
   * Makes the tables fit now. The store does it itself before its first
   * statement, but a bound store never does: call it before the transaction.
   */
  async provision(options?: StoreCall): Promise<void> {
    await this.#driver.provision(options?.signal);
  }

  /**
   * The store as `transaction` sees it: each verb commits or rolls back with
   * it. A bound store names its tables in its own schema and runs in the
   * transaction. There a failed statement ends the whole transaction.
   */
  bind(
    this: StreamStore<'postgres'>,
    transaction: PostgresDatabaseTransaction,
  ): StreamStore<'postgres'> {
    const bound = new StreamStore(this.#database);
    bound.#driver = new PostgresStreamDriver(
      transaction,
      this.#database.schema,
    );
    return bound;
  }

  /** No `await` stands before the verb when the provision gives undefined. */
  async #run<T>(
    options: StoreCall | undefined,
    verb: (driver: StreamDriver, signal: Signal) => Promise<T>,
  ): Promise<T> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const provisioned = this.#driver.provision(signal);
    if (provisioned !== undefined) await provisioned;
    return verb(this.#driver, signal);
  }

  async createStream(stream: StreamData, options?: StoreCall): Promise<void> {
    return this.#run(options, (driver, signal) =>
      driver.createStream(stream, signal),
    );
  }

  /**
   * Stores a queued stream with the id (`created`), or gives the stream that
   * has it, whatever its status.
   */
  async register(
    streamId: string,
    options?: StoreCall,
  ): Promise<{ stream: StreamData; created: boolean }> {
    const registered = await this.#run(options, (driver, signal) =>
      driver.registerStream(queuedStream(streamId), signal),
    );
    if (registered === undefined) {
      throw new Error(
        `Stream "${streamId}" disappeared between upsert and fetch`,
      );
    }
    return registered;
  }

  async getStream(
    streamId: string,
    options?: StoreCall,
  ): Promise<StreamData | undefined> {
    return this.#run(options, (driver, signal) =>
      driver.getStream(streamId, signal),
    );
  }

  async getStreamStatus(
    streamId: string,
    options?: StoreCall,
  ): Promise<StreamStatus | undefined> {
    return this.#run(options, (driver, signal) =>
      driver.getStreamStatus(streamId, signal),
    );
  }

  /** The oldest stream first. */
  async listStreamIds(
    options?: ListStreamIdsOptions & StoreCall,
  ): Promise<string[]> {
    return this.#run(options, (driver, signal) =>
      driver.listStreamIds(options ?? {}, signal),
    );
  }

  async listRunningStreamIds(options?: StoreCall): Promise<string[]> {
    return this.listStreamIds({ ...options, status: 'running' });
  }

  /**
   * Atomically read and conditionally update a stream while holding the
   * store's write lock for that stream. Concurrent calls for the same stream
   * must observe one another's committed updates.
   *
   * The updater is synchronous and should be free of side effects. Return
   * `undefined` to leave the stream unchanged. `updated` reports whether this
   * caller persisted an update.
   */
  async updateStream(
    streamId: string,
    update: StreamUpdater,
    options?: StoreCall,
  ): Promise<StreamUpdateResult> {
    const result = await this.#run(options, (driver, signal) =>
      driver.updateStream(streamId, update, signal),
    );
    if (result === undefined) {
      throw new Error(`updateStream: stream "${streamId}" not found`);
    }
    return result;
  }

  /**
   * Moves a stream to `status` and stores the time of it. An ended stream
   * stays as it is, and only a queued one starts to run.
   */
  async updateStreamStatus(
    streamId: string,
    status: StreamStatus,
    options?: { error?: string } & StoreCall,
  ): Promise<void> {
    return this.#run(options, (driver, signal) =>
      driver.transition(streamId, transitionTo(status, options?.error), signal),
    );
  }

  /** Stores the chunks and fails each stream that they end with an error: all of it, or nothing. */
  async appendChunks(
    chunks: StreamChunkData[],
    options?: StoreCall,
  ): Promise<void> {
    if (chunks.length === 0) return;
    const ends = collectStreamFailures(chunks).map(({ streamId, error }) => ({
      streamId,
      ...transitionTo('failed', error),
    }));
    return this.#run(options, (driver, signal) =>
      driver.appendChunks(chunks, ends, signal),
    );
  }

  /** The chunks in the order of `seq`, from `fromSeq` on and at most `limit`. */
  async getChunks(
    streamId: string,
    fromSeq?: number,
    limit?: number,
    options?: StoreCall,
  ): Promise<StreamChunkData[]> {
    const stored = await this.#run(options, (driver, signal) =>
      driver.getChunks(streamId, { fromSeq, limit }, signal),
    );
    return Promise.all(
      stored.map(async (chunk): Promise<StreamChunkData> => ({
        ...chunk,
        data: await toStreamPart(chunk.data),
      })),
    );
  }

  /** Its chunks go with it. */
  async deleteStream(streamId: string, options?: StoreCall): Promise<void> {
    return this.#run(options, (driver, signal) =>
      driver.deleteStream(streamId, signal),
    );
  }

  /** Makes an ended stream a queued one with no chunks. */
  async reopenStream(
    streamId: string,
    options?: StoreCall,
  ): Promise<StreamData> {
    const stream = queuedStream(streamId);
    await this.#run(options, (driver, signal) =>
      driver.replaceStream(
        stream,
        (status) => {
          if (status === undefined) {
            throw new Error(`Stream "${streamId}" not found`);
          }
          if (status === 'queued' || status === 'running') {
            throw new Error(
              `Cannot reopen stream "${streamId}" with status "${status}". Only terminal streams can be reopened.`,
            );
          }
        },
        signal,
      ),
    );
    return stream;
  }
}
