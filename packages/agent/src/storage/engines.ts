import type { PostgresDatabase } from '@zukhruf/database/postgres';
import type { SqliteDatabase } from '@zukhruf/database/sqlite';

/** The database of each engine that the stores of this package run on, by the name in its `engine`. */
export interface Engines {
  readonly sqlite: SqliteDatabase;
  readonly postgres: PostgresDatabase;
}

export type Engine = keyof Engines;
