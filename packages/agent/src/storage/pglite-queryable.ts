import type { PGlite, Transaction } from '@electric-sql/pglite';
import {
  type PostgresParameter,
  type PostgresQueryable,
  type PostgresRow,
  PostgresTransactionAlreadyClosedError,
  mapDriverError,
} from '@zukhruf/sql/postgres';

type QueryOptions = Parameters<PostgresQueryable['query']>[2];
type TransactionOptions = Parameters<PostgresQueryable['transaction']>[1];

/**
 * The Postgres port of @zukhruf/sql over one PGlite, whose owner closes it.
 * PGlite is one session, and a call waits for the transaction that is open, so
 * a transaction runs alone at every isolation level. A signal stops a call
 * before its statement; it cancels none that runs.
 *
 * @zukhruf/sql has no PGlite connector (zukhruf #10523), and this one does not
 * keep these rules of the port:
 * - A statement that failed and that the work did not await does not reject the
 *   transaction, whose rows are then lost.
 * - A statement, or a second inner transaction, beside a running inner
 *   transaction is not refused.
 * - A call on an inner transaction that has ended is not refused while the
 *   outer one runs.
 * - An isolation level on an inner transaction is not refused.
 * - A statement after a failed one that the work caught rejects the transaction
 *   with Postgres's 25P02, not with the first failure, unless the work catches
 *   it too.
 * - A statement sent after the transaction's signal aborted still runs; the
 *   transaction then rolls back.
 * - A work that sends COMMIT itself and then throws keeps its rows, and the
 *   caller gets the work's error, not that the transaction was already closed.
 */
export class PgliteQueryable implements PostgresQueryable {
  readonly #pglite: PGlite;

  constructor(pglite: PGlite) {
    this.#pglite = pglite;
  }

  async query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: QueryOptions,
  ): Promise<readonly PostgresRow[]> {
    options?.signal?.throwIfAborted();
    return rowsFrom(this.#pglite, sql, parameters);
  }

  async transaction<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    options?.signal?.throwIfAborted();
    return this.#pglite.transaction(async (transaction) => {
      const queryable = new PgliteTransactionQueryable(transaction);
      const value = await work(queryable);
      queryable.assertCommits();
      options?.signal?.throwIfAborted();
      return value;
    });
  }
}

/** The open transaction: an inner one joins it, with no savepoint. */
class PgliteTransactionQueryable implements PostgresQueryable {
  readonly #transaction: Transaction;
  /** The failures since the last statement that succeeded: one that a savepoint undid does not end the transaction. */
  #failures: unknown[] = [];

  constructor(transaction: Transaction) {
    this.#transaction = transaction;
  }

  async query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: QueryOptions,
  ): Promise<readonly PostgresRow[]> {
    options?.signal?.throwIfAborted();
    try {
      const rows = await rowsFrom(this.#transaction, sql, parameters);
      this.#failures = [];
      return rows;
    } catch (error) {
      if (this.#transaction.closed)
        throw new PostgresTransactionAlreadyClosedError(
          'The transaction has ended: a statement on it came after its end.',
          error,
        );
      this.#failures.push(error);
      throw error;
    }
  }

  async transaction<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    options?.signal?.throwIfAborted();
    return work(this);
  }

  /** Throws the first statement that failed: Postgres answers its COMMIT with a ROLLBACK, which PGlite does not tell. */
  assertCommits(): void {
    if (this.#failures.length > 0) throw this.#failures[0];
  }
}

async function rowsFrom(
  database: Pick<PGlite | Transaction, 'query'>,
  sql: string,
  parameters: readonly PostgresParameter[],
): Promise<readonly PostgresRow[]> {
  try {
    return (await database.query<PostgresRow>(sql, [...parameters])).rows;
  } catch (error) {
    throw mapDriverError(error);
  }
}
