import { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';

import { assertSqlIdentifier } from '../sql-identifier.ts';

/**
 * The schema, tables and indexes of the Postgres stream store, with the
 * ledger of @zukhruf/schema-drift in the same schema. The host applies it with
 * rows 'keep' before the first store opens.
 */
export function declaration(schema: string): PostgresDeclaration {
  assertSqlIdentifier(schema, 'schema');
  return new PostgresDeclaration(
    [
      `CREATE SCHEMA "${schema}"`,
      `CREATE TABLE "${schema}"."streams" (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  created_at BIGINT NOT NULL,
  started_at BIGINT,
  finished_at BIGINT,
  cancel_requested_at BIGINT,
  error TEXT
)`,
      `CREATE TABLE "${schema}"."stream_chunks" (
  stream_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  data JSONB NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (stream_id, seq),
  FOREIGN KEY (stream_id) REFERENCES "${schema}"."streams"(id) ON DELETE CASCADE
)`,
      `CREATE INDEX "idx_streams_created_at_id"
  ON "${schema}"."streams"(created_at, id)`,
      `CREATE INDEX "idx_streams_status_created_at_id"
  ON "${schema}"."streams"(status, created_at, id)`,
    ],
    { name: '@deepagents/context/stream', ledgerSchema: schema },
  );
}
