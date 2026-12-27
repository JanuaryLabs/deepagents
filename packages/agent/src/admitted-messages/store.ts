import type { PostgresDatabaseTransaction } from '@zukhruf/database/postgres';
import { z } from 'zod';

import type { StoreCall } from '@deepagents/context';

import type { Engine, Engines } from '../storage/engines.ts';
import type {
  AdmittedMessageDriver,
  Signal,
} from './drivers/admitted-message-driver.ts';
import { PostgresAdmittedMessageDriver } from './drivers/postgres-admitted-message-driver.ts';
import { SqliteAdmittedMessageDriver } from './drivers/sqlite-admitted-message-driver.ts';

/** One digest at most: `turn_id` is the primary key. */
const digestRows = z.array(z.object({ digest: z.string() })).max(1);

const drivers: {
  readonly [E in Engine]: (database: Engines[E]) => AdmittedMessageDriver;
} = {
  sqlite: (database) => new SqliteAdmittedMessageDriver(database),
  postgres: (database) =>
    new PostgresAdmittedMessageDriver(database, database.schema),
};

/**
 * The digest of the user message each turn was admitted for, in SQLite or
 * Postgres, which every worker on the database shares. It is written with the
 * turn's stream, so a resend of a message id can be told from a reuse of it
 * for other content in every status of the turn: the chain holds the message
 * only once the turn has run.
 *
 * The host builds the database and closes its connection. Before its first
 * statement the store makes its table in it and keeps its rows, or only checks
 * it (`SchemaDriftError`) when the database was built with `migrate: false`. On
 * SQLite each verb has run its SQL when its call returns, so a host can call it
 * inside a transaction of the connection. Before a raw `BEGIN`, call
 * `provision()`: the store does not see a `ROLLBACK` undo its table, and does
 * not make it again. `database.transaction` needs no such call. A raw
 * transaction that writes after a read starts with `BEGIN IMMEDIATE`: after
 * `digestOf` in a deferred `BEGIN`, `record` does not wait for another writer,
 * but fails at once with `database is locked`.
 */
export class AdmittedMessageStore<E extends Engine = Engine> {
  /** The engine of its database: `bind` is there on 'postgres' alone. */
  readonly engine: E;
  readonly #database: Engines[E] & { readonly engine: E };
  #driver: AdmittedMessageDriver;

  /** Runs no query. */
  constructor(database: Engines[E] & { readonly engine: E }) {
    this.engine = database.engine;
    this.#database = database;
    this.#driver = drivers[database.engine](database);
  }

  /**
   * Makes the table fit now. The store does it itself before its first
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
    this: AdmittedMessageStore<'postgres'>,
    transaction: PostgresDatabaseTransaction,
  ): AdmittedMessageStore<'postgres'> {
    const bound = new AdmittedMessageStore(this.#database);
    bound.#driver = new PostgresAdmittedMessageDriver(
      transaction,
      this.#database.schema,
    );
    return bound;
  }

  /** No `await` stands before the verb when the provision gives undefined. */
  async #run<T>(
    options: StoreCall | undefined,
    verb: (driver: AdmittedMessageDriver, signal: Signal) => Promise<T>,
  ): Promise<T> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const provisioned = this.#driver.provision(signal);
    if (provisioned !== undefined) await provisioned;
    return verb(this.#driver, signal);
  }

  /** The digest the turn `turnId` was admitted with, if it was admitted for a user message. */
  async digestOf(
    turnId: string,
    options?: StoreCall,
  ): Promise<string | undefined> {
    const rows = await this.#run(options, (driver, signal) =>
      driver.digests(turnId, signal),
    );
    return digestRows.parse(rows)[0]?.digest;
  }

  /** Records the digest of the message the turn `turnId` of chat `chatId` was admitted for. */
  async record(
    turnId: string,
    chatId: string,
    digest: string,
    options?: StoreCall,
  ): Promise<void> {
    return this.#run(options, (driver, signal) =>
      driver.record(turnId, chatId, digest, signal),
    );
  }

  /** Removes the digests of the turns of chat `chatId`. */
  async forget(chatId: string, options?: StoreCall): Promise<void> {
    return this.#run(options, (driver, signal) =>
      driver.forget(chatId, signal),
    );
  }
}
