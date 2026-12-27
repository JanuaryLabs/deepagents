import type { PostgresDatabase } from '@zukhruf/database/postgres';
import type { SqliteDatabase } from '@zukhruf/database/sqlite';
import type { SqlServerDatabase } from '@zukhruf/database/sqlserver';

/** The database of each engine that a store runs on, by the name in its `engine`. */
export interface Engines {
  readonly sqlite: SqliteDatabase;
  readonly postgres: PostgresDatabase;
  readonly sqlserver: SqlServerDatabase;
}

export type Engine = keyof Engines;
