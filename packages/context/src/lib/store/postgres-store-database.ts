import {
  PostgresDatabase,
  PostgresDatabaseTransaction,
} from '@zukhruf/database/postgres';
import type { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import {
  type PostgresParameter,
  type PostgresQueryable,
  type PostgresRow,
  PostgresTransactionAlreadyClosedError,
} from '@zukhruf/sql/postgres';
import type { Pool } from 'pg';
import { z } from 'zod';

import { assertSqlIdentifier } from '../sql-identifier.ts';

/**
 * The open transactions that run an inner one. Only the refusal of a second
 * inner transaction can go once the @zukhruf/sql release that refuses it
 * itself is installed (zukhruf #11395). The refusals of a plain query beside a
 * running inner one, and of a call after the work has ended (`over`), stay
 * until this class goes (step 5 of deepagents #9065).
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

/**
 * Where a Postgres store reads and writes: its schema on the host's pool, or
 * on one open transaction once `bind` has narrowed it. A store holds one and
 * builds its `bind(tx)` view from `database.bind(tx)`.
 */
export class PostgresStoreDatabase {
  readonly schema: string;
  readonly #at: PostgresDatabase | PostgresDatabaseTransaction;

  constructor(db: Pool | PostgresDatabaseTransaction, schema = 'public') {
    assertSqlIdentifier(schema, 'schema');
    this.schema = schema;
    this.#at =
      'queryable' in db
        ? db
        : new PostgresDatabase(new NodePostgresQueryable(db), { schema });
  }

  /** Where the next call runs. Throws when its transaction is over or runs an inner one. */
  #usable(): PostgresQueryable {
    const { queryable } = this.#at;
    if (over.has(queryable)) {
      throw new PostgresTransactionAlreadyClosedError(
        'PostgresStoreDatabase: the work of this transaction has ended',
        undefined,
      );
    }
    refuseBusy(queryable);
    return queryable;
  }

  /** The same schema, read and written inside `tx`. */
  bind(tx: PostgresDatabaseTransaction): PostgresStoreDatabase {
    return new PostgresStoreDatabase(tx, this.schema);
  }

  /** `name` qualified by the schema, quoted for SQL. */
  table(name: string): string {
    return `"${this.schema}"."${name}"`;
  }

  /** Throws `SchemaDriftError` when an object of `declaration` is missing or stale; runs no DDL. */
  async check(declaration: PostgresDeclaration): Promise<void> {
    await declaration.check(this.#usable());
  }

  async query(
    text: string,
    values: readonly PostgresParameter[] = [],
  ): Promise<readonly PostgresRow[]> {
    return this.#usable().query(text, values);
  }

  async rows<Row extends z.ZodType>(
    row: Row,
    text: string,
    values?: readonly PostgresParameter[],
  ): Promise<z.output<Row>[]> {
    return z.array(row).parse(await this.query(text, values));
  }

  /**
   * Runs `fn` in a transaction: its own on the pool, or the one this database
   * is bound to. There `fn` joins it with no savepoint, so a failed statement
   * ends the whole transaction, and every other call on it through a
   * `PostgresStoreDatabase`, or a store bound to it, is refused while `fn`
   * runs. Once `fn` settles, every later such call on its `tx` is refused. A
   * direct call on `tx.queryable` skips both checks: only @zukhruf/sql guards
   * it, and refuses one on an inner transaction only when the outer one ends.
   * Rejects when `fn` resolves while an inner transaction still runs, which a
   * commit would cut in half.
   */
  async transaction<T>(
    fn: (tx: PostgresDatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    const work = async (tx: PostgresDatabaseTransaction): Promise<T> => {
      try {
        const value = await fn(tx);
        refuseBusy(tx.queryable);
        return value;
      } finally {
        over.add(tx.queryable);
      }
    };
    const at = this.#at;
    if (at instanceof PostgresDatabase) return at.transaction(work);
    const outer = this.#usable();
    busy.add(outer);
    try {
      return await outer.transaction((inner) =>
        work(new PostgresDatabaseTransaction(inner, { schema: this.schema })),
      );
    } finally {
      busy.delete(outer);
    }
  }
}
