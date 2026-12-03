import { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';

/**
 * The tables of PostgresFs in `schema`, with the ledger of schema-drift in the
 * same schema. The host applies it; PostgresFs only checks it.
 */
export function declaration(schema: string): PostgresDeclaration {
  if (!/^[a-zA-Z_]\w*$/.test(schema)) {
    throw new Error(`Invalid schema name: "${schema}"`);
  }
  return new PostgresDeclaration(
    [
      `CREATE SCHEMA "${schema}"`,
      `CREATE TABLE "${schema}"."fs_entries" (
  path TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  mode INTEGER NOT NULL,
  size BIGINT NOT NULL,
  mtime BIGINT NOT NULL,
  symlink_target TEXT
)`,
      `CREATE INDEX "idx_fs_entries_type" ON "${schema}"."fs_entries"(type)`,
      `CREATE TABLE "${schema}"."fs_chunks" (
  path TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  data BYTEA NOT NULL,
  PRIMARY KEY (path, chunk_index),
  FOREIGN KEY (path) REFERENCES "${schema}"."fs_entries"(path) ON DELETE CASCADE ON UPDATE CASCADE
)`,
    ],
    { name: '@deepagents/text2sql/fs', ledgerSchema: schema },
  );
}
