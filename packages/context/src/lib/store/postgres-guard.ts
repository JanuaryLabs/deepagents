import {
  type PostgresDatabase,
  PostgresDatabaseTransaction,
} from '@zukhruf/database/postgres';
import {
  type PostgresQueryable,
  PostgresTransactionAlreadyClosedError,
} from '@zukhruf/sql/postgres';

/** Where a Postgres store runs its SQL: the host's database, or one open transaction. */
export type PostgresPlace = PostgresDatabase | PostgresDatabaseTransaction;

/**
 * The open transactions that run an inner one. @zukhruf/sql refuses a second
 * inner transaction itself, but not a plain query beside a running inner one,
 * nor at once a call after the work has ended (`over`). The stores of one
 * transaction share the two sets, so a call of one store is refused while
 * another one's inner transaction runs.
 */
const busy = new WeakSet<PostgresQueryable>();

/** The transactions, inner ones too, whose work has ended: @zukhruf/sql refuses a call only some microtasks later, and one of an inner transaction only when the outer one ends. */
const over = new WeakSet<PostgresQueryable>();

function refuseBusy(queryable: PostgresQueryable): void {
  if (busy.has(queryable)) {
    throw new Error(
      'PostgresStoreDatabase: another call on this transaction is still running; run its work in sequence',
    );
  }
}

/** Where the next call runs. Throws when its transaction is over or runs an inner one. */
export function usable(at: PostgresPlace): PostgresQueryable {
  const { queryable } = at;
  if (over.has(queryable)) {
    throw new PostgresTransactionAlreadyClosedError(
      'PostgresStoreDatabase: the work of this transaction has ended',
      undefined,
    );
  }
  refuseBusy(queryable);
  return queryable;
}

/**
 * Runs `work` in a transaction: its own on the database, or the open one that
 * `at` is. There `work` joins it with no savepoint, so a failed statement ends
 * the whole transaction. Every other call on it through `usable` is refused
 * while `work` runs, and once `work` settles every later one on its
 * transaction. Rejects when `work` resolves while an inner transaction still
 * runs, which a commit would cut in half.
 */
export async function inTransaction<T>(
  at: PostgresPlace,
  work: (transaction: PostgresDatabaseTransaction) => Promise<T>,
  options?: { readonly signal?: AbortSignal },
): Promise<T> {
  const guarded = async (
    transaction: PostgresDatabaseTransaction,
  ): Promise<T> => {
    try {
      const value = await work(transaction);
      refuseBusy(transaction.queryable);
      return value;
    } finally {
      over.add(transaction.queryable);
    }
  };
  if ('transaction' in at) return at.transaction(guarded, options);
  const outer = usable(at);
  busy.add(outer);
  try {
    return await outer.transaction(
      (inner) =>
        guarded(new PostgresDatabaseTransaction(inner, { schema: at.schema })),
      options,
    );
  } finally {
    busy.delete(outer);
  }
}
