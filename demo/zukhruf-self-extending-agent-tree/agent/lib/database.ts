import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import pg from 'pg';

/** The app's pool on the world's database: the mirror, the chats, their locks, the mailboxes and the regenerate marks. */
export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 8,
  application_name: 'zukhruf-self-extending-agent-tree',
});

/** The app's database over the pool: each store makes its own tables in it. */
export const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
  schema: 'public',
});
