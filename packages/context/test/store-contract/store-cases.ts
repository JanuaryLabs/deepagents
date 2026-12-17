import { NodePostgresQueryable } from '@zukhruf/sql/postgres';
import { SqlServerDataSource } from '@zukhruf/sql/sqlserver';
import { Postgres } from '@zukhruf/testing/postgres';
import { Sqlite } from '@zukhruf/testing/sqlite';
import { SqlServer } from '@zukhruf/testing/sqlserver';
import type { DatabaseSync } from 'node:sqlite';

import {
  type ContextStore,
  PostgresContextStore,
  PostgresStoreDatabase,
  type PostgresStoreOptions,
  SqliteContextStore,
} from '@deepagents/context';
import {
  SqlServerContextStore,
  type SqlServerStoreOptions,
} from '@deepagents/context/sqlserver';

import { waitForFtsReady } from '../sqlserver/wait-for-fts-ready.ts';

/** Applies the store's declaration, as a host does before it opens the store. */
async function withPostgresContextTables(
  options: PostgresStoreOptions,
): Promise<PostgresStoreOptions> {
  const database = new PostgresStoreDatabase(options.pool, options.schema);
  await PostgresContextStore.declaration(database.schema).apply(
    new NodePostgresQueryable(options.pool),
    { rows: 'keep' },
  );
  return options;
}

/** Applies the store's declaration, as a host does before it opens the store. */
async function withSqlServerContextTables(
  options: SqlServerStoreOptions,
): Promise<SqlServerStoreOptions> {
  await SqlServerContextStore.declaration(options.schema).apply(
    options.queryable,
    { rows: 'keep' },
  );
  return options;
}

/** Applies the context store's declarations, as a host does before it opens the store. */
function withContextTables(db: DatabaseSync): DatabaseSync {
  SqliteContextStore.declaration.apply(db, { rows: 'keep' });
  SqliteContextStore.searchDeclaration.apply(db, { rows: 'replace' });
  return db;
}

/** A context store over a fresh database; disposal closes the store, then drops the database. */
export interface OpenStore extends AsyncDisposable {
  readonly store: ContextStore;
  /** Resolves once a search sees every message saved so far. */
  searchable(signal: AbortSignal): Promise<void>;
}

export interface StoreCase {
  readonly name: string;
  /**
   * How the store matches a userId. SQL Server's default collation
   * (Latin1_General_CI_AS) ignores case; PostgreSQL and SQLite do not.
   */
  readonly userIdComparison: 'case-sensitive' | 'case-insensitive';
  /**
   * The order of `rank` in searchMessages results, most relevant first.
   * SQLite's FTS5 bm25 rank is lower for a better match; PostgreSQL's ts_rank
   * and SQL Server's CONTAINSTABLE RANK are higher.
   */
  readonly searchRankOrder: 'ascending' | 'descending';
  open(): Promise<OpenStore>;
}

const sqlite = new Sqlite();
const postgres = new Postgres({ environment: process.env });
const sqlServer = new SqlServer({ environment: process.env });

export const storeCases: readonly StoreCase[] = [
  {
    name: 'sqlite',
    userIdComparison: 'case-sensitive',
    searchRankOrder: 'ascending',
    async open() {
      const database = await sqlite.database();
      return {
        store: new SqliteContextStore(withContextTables(database.connection)),
        searchable: async () => {},
        [Symbol.asyncDispose]: () => database.cleanup(),
      };
    },
  },
  {
    name: 'postgres',
    userIdComparison: 'case-sensitive',
    searchRankOrder: 'descending',
    async open() {
      await using stack = new AsyncDisposableStack();
      const database = stack.use(await postgres.database());
      const store = await PostgresContextStore.open(
        await withPostgresContextTables({
          pool: database.pool(),
        }),
      );
      const owned = stack.move();
      return {
        store,
        searchable: async () => {},
        [Symbol.asyncDispose]: () => owned.disposeAsync(),
      };
    },
  },
  {
    name: 'sqlserver',
    userIdComparison: 'case-insensitive',
    searchRankOrder: 'descending',
    async open() {
      await using stack = new AsyncDisposableStack();
      const database = stack.use(await sqlServer.database());
      const dataSource = stack.use(new SqlServerDataSource(database.config));
      const store = await SqlServerContextStore.open(
        await withSqlServerContextTables({
          queryable: dataSource,
        }),
      );
      const owned = stack.move();
      return {
        store,
        searchable: (signal) => waitForFtsReady(dataSource, signal),
        [Symbol.asyncDispose]: () => owned.disposeAsync(),
      };
    },
  },
];
