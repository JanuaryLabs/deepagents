import pg from 'pg';

/** The app's pool on the world's database: the chats, their locks and the regenerate marks. */
export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 8,
  application_name: 'zukhruf-simple',
});
