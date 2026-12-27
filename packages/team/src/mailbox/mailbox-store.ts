import type { PostgresDatabaseTransaction } from '@zukhruf/database/postgres';

import type { StoreCall } from '@deepagents/context';
import type { ConversationId } from '@deepagents/sessions';

import type { MailboxDriver, Signal } from './drivers/mailbox-driver.ts';
import { PostgresMailboxDriver } from './drivers/postgres-mailbox-driver.ts';
import { SqliteMailboxDriver } from './drivers/sqlite-mailbox-driver.ts';
import type { Engine, Engines } from './engines.ts';
import type {
  InterAgentCommunication,
  MailboxEndTurnResult,
  MailboxEnqueueResult,
} from './types.ts';

const drivers: {
  readonly [E in Engine]: (database: Engines[E]) => MailboxDriver;
} = {
  sqlite: (database) => new SqliteMailboxDriver(database),
  postgres: (database) => new PostgresMailboxDriver(database, database.schema),
};

/**
 * Durable pending-mail storage in SQLite or Postgres, which every worker on
 * the database shares. This is deliberately not an execution queue.
 *
 * The host builds the database and closes its connection. Before its first
 * statement the store makes its tables in it and keeps their rows, or only
 * checks them (`SchemaDriftError`) when the database was built with
 * `migrate: false`. On SQLite each verb has run its SQL when its call returns,
 * so a host can call it inside a transaction of the connection. Before a raw
 * `BEGIN`, call `provision()`: the store does not see a `ROLLBACK` undo its
 * tables, and does not make them again. `database.transaction` needs no such
 * call. A raw transaction that writes starts with `BEGIN IMMEDIATE`: both
 * drains, and `enqueue` of a final answer, read before they write, so as the
 * first verb of a deferred `BEGIN` they do not wait for another writer, but
 * fail at once with `database is locked`.
 */
export class MailboxStore<E extends Engine = Engine> {
  /** The engine of its database: `bind` is there on 'postgres' alone. */
  readonly engine: E;
  readonly #database: Engines[E] & { readonly engine: E };
  #driver: MailboxDriver;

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
   * it, and a write holds the recipient's lock until it ends. A bound store
   * names its tables in its own schema and runs in the transaction. There a
   * failed statement ends the whole transaction.
   */
  bind(
    this: MailboxStore<'postgres'>,
    transaction: PostgresDatabaseTransaction,
  ): MailboxStore<'postgres'> {
    const bound = new MailboxStore(this.#database);
    bound.#driver = new PostgresMailboxDriver(
      transaction,
      this.#database.schema,
    );
    return bound;
  }

  /** No `await` stands before the verb when the provision gives undefined. */
  async #run<T>(
    options: StoreCall | undefined,
    verb: (driver: MailboxDriver, signal: Signal) => Promise<T>,
  ): Promise<T> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const provisioned = this.#driver.provision(signal);
    if (provisioned !== undefined) await provisioned;
    return verb(this.#driver, signal);
  }

  /** Marks the recipient as busy with the turn, in place of an earlier one. */
  async beginTurn(
    recipient: ConversationId,
    turnId: string,
    options?: StoreCall,
  ): Promise<void> {
    return this.#run(options, (driver, signal) =>
      driver.beginTurn(recipient, turnId, signal),
    );
  }

  /** Stores the mail once for each id. A final answer that was drained is not stored again. */
  async enqueue(
    communication: InterAgentCommunication,
    options?: StoreCall,
  ): Promise<MailboxEnqueueResult> {
    return this.#run(options, (driver, signal) =>
      driver.enqueue(communication, signal),
    );
  }

  /** Ends the turn when it is still the recipient's. */
  async endTurn(
    recipient: ConversationId,
    turnId: string,
    options?: StoreCall,
  ): Promise<MailboxEndTurnResult> {
    return this.#run(options, (driver, signal) =>
      driver.endTurn(recipient, turnId, signal),
    );
  }

  async hasPending(
    recipient: ConversationId,
    options?: StoreCall,
  ): Promise<boolean> {
    return this.#run(options, (driver, signal) =>
      driver.hasPending(recipient, signal),
    );
  }

  /** Whether undelivered mail sent with `MessageDeliveryModes.TriggerTurn` waits for the recipient. */
  async hasPendingTriggerTurn(
    recipient: ConversationId,
    options?: StoreCall,
  ): Promise<boolean> {
    return this.#run(options, (driver, signal) =>
      driver.hasPendingTriggerTurn(recipient, signal),
    );
  }

  /** Consumes the contiguous queue-only prefix, stopping before the first trigger. */
  async drainLeadingQueueOnly(
    recipient: ConversationId,
    options?: StoreCall,
  ): Promise<InterAgentCommunication[]> {
    return this.#run(options, (driver, signal) =>
      driver.drain(
        recipient,
        (pending) => {
          const trigger = pending.findIndex(({ triggerTurn }) => triggerTurn);
          return trigger === -1 ? pending.length : trigger;
        },
        signal,
      ),
    );
  }

  /** Draining is consumption: removes and returns all pending mail in FIFO order. */
  async drain(
    recipient: ConversationId,
    options?: StoreCall,
  ): Promise<InterAgentCommunication[]> {
    return this.#run(options, (driver, signal) =>
      driver.drain(recipient, (pending) => pending.length, signal),
    );
  }

  /** Removes the recipient's pending mail and its turn activity, as deleting its chat does. */
  async forget(recipient: ConversationId, options?: StoreCall): Promise<void> {
    return this.#run(options, (driver, signal) =>
      driver.forget(recipient, signal),
    );
  }
}

/** The part of the mailbox that writes inside a caller's transaction. */
export type TransactionalMailboxStore = Pick<
  MailboxStore,
  'enqueue' | 'beginTurn' | 'hasPendingTriggerTurn' | 'forget'
>;
