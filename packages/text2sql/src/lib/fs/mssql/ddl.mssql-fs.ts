import { SqlServerDeclaration } from '@zukhruf/schema-drift/sqlserver';

/**
 * The tables of MssqlFs in `schema`, with the ledger of schema-drift in the
 * same schema. The host applies it; MssqlFs only checks it.
 */
export function declaration(schema: string): SqlServerDeclaration {
  if (!/^[a-zA-Z_]\w*$/.test(schema)) {
    throw new Error(`Invalid schema name: "${schema}"`);
  }
  return new SqlServerDeclaration(
    [
      `CREATE SCHEMA [${schema}]`,
      `CREATE TABLE [${schema}].[fs_entries] (
  path NVARCHAR(900) PRIMARY KEY,
  type NVARCHAR(20) NOT NULL,
  mode INT NOT NULL,
  size BIGINT NOT NULL,
  mtime BIGINT NOT NULL,
  symlinkTarget NVARCHAR(900) NULL
)`,
      `CREATE INDEX [idx_${schema}_fs_entries_type] ON [${schema}].[fs_entries](type)`,
      `CREATE TABLE [${schema}].[fs_chunks] (
  path NVARCHAR(900) NOT NULL,
  chunkIndex INT NOT NULL,
  data VARBINARY(MAX) NOT NULL,
  PRIMARY KEY (path, chunkIndex),
  FOREIGN KEY (path) REFERENCES [${schema}].[fs_entries](path) ON DELETE CASCADE ON UPDATE CASCADE
)`,
    ],
    { name: '@deepagents/text2sql/fs', ledgerSchema: schema },
  );
}
