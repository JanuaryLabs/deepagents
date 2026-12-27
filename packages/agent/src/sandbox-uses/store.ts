import type { PostgresDatabaseTransaction } from '@zukhruf/database/postgres';

import type { StoreCall } from '@deepagents/context';

import type { Engine, Engines } from '../storage/engines.ts';
import { PostgresSandboxUseDriver } from './drivers/postgres-sandbox-use-driver.ts';
import type { SandboxUseDriver, Signal } from './drivers/sandbox-use-driver.ts';
import { SqliteSandboxUseDriver } from './drivers/sqlite-sandbox-use-driver.ts';
import type { SandboxUse } from './sandbox-use.ts';

const drivers: {
  readonly [E in Engine]: (database: Engines[E]) => SandboxUseDriver;
} = {
  sqlite: (database) => new SqliteSandboxUseDriver(database),
  postgres: (database) =>
    new PostgresSandboxUseDriver(database, database.schema),
};

/**
 * The last use of each chat's sandbox outside a turn, in SQLite or Postgres,
 * which every worker on the database shares, so a stop armed for an earlier
 * use can be told from the stop of the last one. A turn's end is not recorded
 * here: its stream holds it, and the turn's id on a use says which turn the
 * use came after. The time is of the Postgres server's clock, or of the clock
 * of the process on SQLite.
 *
 * The host builds the database and closes its connection. Before its first
 * statement the store makes its table in it and keeps its rows, or only checks
 * it (`SchemaDriftError`) when the database was built with `migrate: false`. On
 * SQLite each verb has run its SQL when its call returns, so a host can call it
 * inside a transaction of the connection. Before a raw `BEGIN`, call
 * `provision()`: the store does not see a `ROLLBACK` undo its table, and does
 * not make it again. `database.transaction` needs no such call. A raw
 * transaction that writes after a read starts with `BEGIN IMMEDIATE`: after
 * `lastUse` in a deferred `BEGIN`, `record` does not wait for another writer,
 * but fails at once with `database is locked`.
 */
export class SandboxUseStore<E extends Engine = Engine> {
  /** The engine of its database: `bind` is there on 'postgres' alone. */
  readonly engine: E;
  readonly #database: Engines[E] & { readonly engine: E };
  #driver: SandboxUseDriver;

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
    this: SandboxUseStore<'postgres'>,
    transaction: PostgresDatabaseTransaction,
  ): SandboxUseStore<'postgres'> {
    const bound = new SandboxUseStore(this.#database);
    bound.#driver = new PostgresSandboxUseDriver(
      transaction,
      this.#database.schema,
    );
    return bound;
  }

  /** No `await` stands before the verb when the provision gives undefined. */
  async #run<T>(
    options: StoreCall | undefined,
    verb: (driver: SandboxUseDriver, signal: Signal) => Promise<T>,
  ): Promise<T> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const provisioned = this.#driver.provision(signal);
    if (provisioned !== undefined) await provisioned;
    return verb(this.#driver, signal);
  }

  /** The last use of the sandbox of chat `chatId`, if one is recorded. */
  async lastUse(
    chatId: string,
    options?: StoreCall,
  ): Promise<SandboxUse | undefined> {
    return this.#run(options, (driver, signal) =>
      driver.lastUse(chatId, signal),
    );
  }

  /**
   * Records a use of the sandbox of chat `chatId` after the turn `turnId`, at
   * the database's time or at the recorded last use's when that is later.
   * Resolves with the time recorded.
   */
  async record(
    chatId: string,
    turnId: string | null,
    options?: StoreCall,
  ): Promise<number> {
    return this.#run(options, (driver, signal) =>
      driver.record(chatId, turnId, signal),
    );
  }

  /** Removes the last use of the sandbox of chat `chatId`. */
  async forget(chatId: string, options?: StoreCall): Promise<void> {
    return this.#run(options, (driver, signal) =>
      driver.forget(chatId, signal),
    );
  }
}
