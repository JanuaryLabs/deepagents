import { Lock } from '@zukhruf/async';
import type { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { EventEmitter, on } from 'node:events';
import pMemoize from 'p-memoize';
import type { Notification, Pool, PoolClient } from 'pg';
import { z } from 'zod';

import { assertSqlIdentifier } from '../sql-identifier.ts';
import { parseJson } from '../store/columns.ts';
import type { StreamChange, StreamChangeSource } from './change-source.ts';
import {
  DEFAULT_POSTGRES_STREAM_CHANGES_CHANNEL,
  declaration,
} from './ddl.stream.postgres-notify.ts';

export interface PostgresNotifyChangeSourceOptions {
  /** The host's pool; the source borrows it and never ends it. */
  pool: Pool;
  schema?: string;
  channel?: string;
}

interface ListenerHandlers {
  readonly notification: (message: Notification) => void;
  readonly error: (error: Error) => void;
  readonly end: () => void;
}

/** No LISTEN connection: the next subscriber opens one. */
const NOT_LISTENING = {
  release: (): Promise<void> => Promise.resolve(),
  fail: (): void => {},
};

/** The LISTEN connection, with the handlers this source put on it. */
class Listening {
  readonly #client: PoolClient;
  readonly #handlers: ListenerHandlers;

  constructor(client: PoolClient, handlers: ListenerHandlers) {
    this.#client = client;
    this.#handlers = handlers;
    client.on('notification', handlers.notification);
    client.on('error', handlers.error);
    client.on('end', handlers.end);
  }

  /** Stops listening and returns the connection to the pool. */
  async release(channel: string): Promise<void> {
    this.#detach();
    try {
      await this.#client.query(`UNLISTEN ${quoteIdentifier(channel)}`);
    } finally {
      this.#client.release();
    }
  }

  /** Gives a broken connection back for the pool to destroy. */
  fail(error: Error | true): void {
    this.#detach();
    this.#client.release(error);
  }

  #detach(): void {
    this.#client.off('notification', this.#handlers.notification);
    this.#client.off('error', this.#handlers.error);
    this.#client.off('end', this.#handlers.end);
  }
}

/** A wakeup for one stream, wrapped so a subscription can tell it from other events. */
class ChangeDelivery {
  readonly change: StreamChange;

  constructor(change: StreamChange) {
    this.change = change;
  }
}

export class PostgresNotifyChangeSource implements StreamChangeSource {
  readonly #pool: Pool;
  readonly #schema: string;
  readonly #channel: string;
  /** Aborts when close() starts: every subscription ends, and no LISTEN connection opens. */
  readonly #closed = new AbortController();
  /** Emits `stream:<id>` with a ChangeDelivery; `error` fails every subscription. */
  readonly #changes = new EventEmitter().setMaxListeners(0);
  #subscriptions = 0;
  #listener: Listening | typeof NOT_LISTENING = NOT_LISTENING;
  /** Concurrent subscribers share one LISTEN setup; a failed one runs again. */
  readonly #listen = pMemoize(() => this.#openListener(), { cache: false });
  /** One release of the LISTEN connection at a time, so close() waits for one still running. */
  readonly #releasing = new Lock();

  readonly #handlers: ListenerHandlers = {
    notification: (message) => {
      this.#handleNotification(message);
    },
    error: (error) => {
      this.#failListener(error);
    },
    end: () => {
      if (!this.#closed.signal.aborted) {
        this.#failListener(
          new Error('PostgreSQL stream notification listener ended'),
        );
      }
    },
  };

  private constructor(options: PostgresNotifyChangeSourceOptions) {
    const schema = options.schema ?? 'public';
    const channel = options.channel ?? DEFAULT_POSTGRES_STREAM_CHANGES_CHANNEL;
    assertSqlIdentifier(schema, 'schema');
    assertSqlIdentifier(channel, 'channel');
    this.#schema = schema;
    this.#channel = channel;
    this.#pool = options.pool;
  }

  /**
   * The stream store's schema, tables and indexes with the functions and
   * triggers that notify `channel`, and the ledger of @zukhruf/schema-drift in
   * the same schema. The host applies it with rows 'keep', in place of
   * `PostgresStreamStore.declaration`, before the first source opens.
   */
  static declaration(
    schema = 'public',
    channel = DEFAULT_POSTGRES_STREAM_CHANGES_CHANNEL,
  ): PostgresDeclaration {
    return declaration(schema, channel);
  }

  /**
   * Checks the stream tables and the notify functions and triggers of
   * `channel`, and gives the source. Throws SchemaDriftError when one is
   * missing or stale, and runs no DDL.
   */
  static async open(
    options: PostgresNotifyChangeSourceOptions,
  ): Promise<PostgresNotifyChangeSource> {
    const source = new PostgresNotifyChangeSource(options);
    await declaration(source.#schema, source.#channel).check(
      new NodePostgresQueryable(source.#pool),
    );
    return source;
  }

  async *subscribe(
    streamId: string,
    signal: AbortSignal,
  ): AsyncIterable<StreamChange> {
    if (this.#closed.signal.aborted) {
      throw new Error('PostgresNotifyChangeSource is closed.');
    }
    if (signal.aborted) return;
    // Listens before LISTEN is ready, so a change in that window is kept.
    const ended = AbortSignal.any([signal, this.#closed.signal]);
    const changes = on(this.#changes, `stream:${streamId}`, {
      signal: ended,
    });
    this.#subscriptions += 1;
    try {
      await this.#ensureListening();
      if (ended.aborted) return;
      yield { kind: 'tick' };

      for await (const [delivery] of changes) {
        if (delivery instanceof ChangeDelivery) yield delivery.change;
      }
    } catch (error) {
      // The caller's signal or close() ended the subscription.
      if (Error.isError(error) && error.name === 'AbortError') return;
      throw error;
    } finally {
      this.#subscriptions -= 1;
      await changes.return?.();
      await this.#releaseListenerIfIdle();
    }
  }

  async close(): Promise<void> {
    if (this.#closed.signal.aborted) return;
    this.#closed.abort();

    // Joins a LISTEN setup in flight; it sees close() and destroys its client.
    // A failed setup already rejected the subscriber that started it.
    await Promise.allSettled([this.#listen()]);
    // The last subscription, ended by the abort, may have taken the
    // connection first; this waits until it is back in the pool, so the
    // host can end the pool.
    await this.#releaseListener();
  }

  async #ensureListening(): Promise<void> {
    if (this.#listener instanceof Listening) return;
    await this.#listen();
  }

  /** A method, so that a check after an await reads the signal again. */
  #isClosed(): boolean {
    return this.#closed.signal.aborted;
  }

  async #openListener(): Promise<void> {
    if (this.#isClosed()) return;
    const client = await this.#pool.connect();
    const listening = new Listening(client, this.#handlers);
    try {
      await client.query(`LISTEN ${quoteIdentifier(this.#channel)}`);
    } catch (error) {
      listening.fail(true);
      throw error;
    }
    if (this.#isClosed()) {
      listening.fail(true);
      return;
    }
    this.#listener = listening;
  }

  #handleNotification(message: Notification): void {
    if (
      message.channel !== this.#channel ||
      message.payload === undefined ||
      message.payload === ''
    )
      return;

    const payload = parsePayload(message.payload);
    if (!payload) return;
    if (payload.schema !== this.#schema) return;
    if (payload.kind !== 'chunks' && payload.kind !== 'status') return;

    const change: StreamChange =
      payload.kind === 'chunks' ? { kind: 'chunks' } : { kind: 'status' };
    this.#changes.emit(
      `stream:${payload.streamId}`,
      new ChangeDelivery(change),
    );
  }

  #failListener(error: Error): void {
    const listener = this.#listener;
    this.#listener = NOT_LISTENING;
    listener.fail(error);
    if (this.#changes.listenerCount('error') > 0) {
      this.#changes.emit('error', error);
    }
  }

  async #releaseListenerIfIdle(): Promise<void> {
    if (this.#subscriptions > 0) return;
    await this.#releaseListener();
  }

  /** Taken at once, so no subscriber joins a connection being released. */
  #releaseListener(): Promise<void> {
    const listener = this.#listener;
    this.#listener = NOT_LISTENING;
    return this.#releasing.run(() => listener.release(this.#channel), {
      signal: undefined,
    });
  }
}

/** What the notify triggers of ddl.stream.postgres-notify.ts send. */
const notificationPayload = z.object({
  schema: z.string(),
  streamId: z.string(),
  kind: z.string(),
});

function parsePayload(
  payload: string,
): z.output<typeof notificationPayload> | undefined {
  try {
    const parsed = notificationPayload.safeParse(parseJson(payload));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}
