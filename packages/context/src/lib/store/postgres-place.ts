import type {
  PostgresDatabase,
  PostgresDatabaseTransaction,
} from '@zukhruf/database/postgres';

/** Where a Postgres driver runs its SQL: the host's database, or one open transaction of it. */
export type PostgresPlace = PostgresDatabase | PostgresDatabaseTransaction;
