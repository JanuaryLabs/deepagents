import {
  PostgresDatabase,
  type PostgresDatabaseTransaction,
} from '@zukhruf/database/postgres';
import type { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import type { PostgresParameter, PostgresRow } from '@zukhruf/sql/postgres';
import type { Pool } from 'pg';
import { z } from 'zod';

import { assertSqlIdentifier } from '../sql-identifier.ts';
import { type PostgresPlace, inTransaction, usable } from './postgres-guard.ts';

/**
 * Where a Postgres store reads and writes: its schema on the host's pool, or
 * on one open transaction once `bind` has narrowed it. A store holds one and
 * builds its `bind(tx)` view from `database.bind(tx)`.
 */
export class PostgresStoreDatabase {
  readonly schema: string;
  readonly #at: PostgresPlace;

  constructor(db: Pool | PostgresDatabaseTransaction, schema = 'public') {
    assertSqlIdentifier(schema, 'schema');
    this.schema = schema;
    this.#at =
      'queryable' in db
        ? db
        : new PostgresDatabase(new NodePostgresQueryable(db), { schema });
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
    await declaration.check(usable(this.#at));
  }

  async query(
    text: string,
    values: readonly PostgresParameter[] = [],
  ): Promise<readonly PostgresRow[]> {
    return usable(this.#at).query(text, values);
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
    return inTransaction(this.#at, fn);
  }
}
