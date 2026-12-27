import type { PostgresDatabaseTransaction } from '@zukhruf/database/postgres';

import type { StoreCall } from '@deepagents/context';

import type {
  DeletedConversationDriver,
  Signal,
} from './drivers/deleted-conversation-driver.ts';
import { PostgresDeletedConversationDriver } from './drivers/postgres-deleted-conversation-driver.ts';
import { SqliteDeletedConversationDriver } from './drivers/sqlite-deleted-conversation-driver.ts';
import type { Engine, Engines } from './engines.ts';

const drivers: {
  readonly [E in Engine]: (database: Engines[E]) => DeletedConversationDriver;
} = {
  sqlite: (database) => new SqliteDeletedConversationDriver(database),
  postgres: (database) =>
    new PostgresDeletedConversationDriver(database, database.schema),
};

/**
 * The tombstones of deleted chats, in SQLite or Postgres, which every worker on
 * the database shares. Chat ids are client-minted, so without them a stale
 * tab's request would create a fresh, empty session or sandbox under a deleted
 * id; with them a deleted id stays refused, for every user, as Codex never
 * returns a deleted thread.
 *
 * The host builds the database and closes its connection. Before its first
 * statement the store makes its table in it and keeps its rows, or only checks
 * it (`SchemaDriftError`) when the database was built with `migrate: false`. On
 * SQLite each verb has run its SQL when its call returns, so a host can call it
 * inside a transaction of the connection. Before a raw `BEGIN`, call
 * `provision()`: the store does not see a `ROLLBACK` undo its table, and does
 * not make it again. `database.transaction` needs no such call. A raw
 * transaction that writes after a read starts with `BEGIN IMMEDIATE`: after
 * `has` in a deferred `BEGIN`, `add` does not wait for another writer, but
 * fails at once with `database is locked`.
 */
export class DeletedConversationStore<E extends Engine = Engine> {
  /** The engine of its database: `bind` is there on 'postgres' alone. */
  readonly engine: E;
  readonly #database: Engines[E] & { readonly engine: E };
  #driver: DeletedConversationDriver;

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
    this: DeletedConversationStore<'postgres'>,
    transaction: PostgresDatabaseTransaction,
  ): DeletedConversationStore<'postgres'> {
    const bound = new DeletedConversationStore(this.#database);
    bound.#driver = new PostgresDeletedConversationDriver(
      transaction,
      this.#database.schema,
    );
    return bound;
  }

  /** No `await` stands before the verb when the provision gives undefined. */
  async #run<T>(
    options: StoreCall | undefined,
    verb: (driver: DeletedConversationDriver, signal: Signal) => Promise<T>,
  ): Promise<T> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const provisioned = this.#driver.provision(signal);
    if (provisioned !== undefined) await provisioned;
    return verb(this.#driver, signal);
  }

  /** Whether a chat with this id was deleted, whoever owned it. */
  async has(chatId: string, options?: StoreCall): Promise<boolean> {
    return this.#run(options, (driver, signal) => driver.has(chatId, signal));
  }

  /** Records that the chat with this id was deleted at `deletedAt`, keeping an earlier record; its owner is not kept. */
  async add(
    chatId: string,
    deletedAt: number,
    options?: StoreCall,
  ): Promise<void> {
    return this.#run(options, (driver, signal) =>
      driver.add(chatId, deletedAt, signal),
    );
  }
}

/** The tombstones as read outside an admission, which only an admission writes. */
export type DeletedConversations = Pick<DeletedConversationStore, 'has'>;
