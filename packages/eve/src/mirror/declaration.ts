import { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';

/** The mirror's registry, lines and feed in `schema`, with the ledger of schema-drift in the same schema. */
export function declaration(schema: string): PostgresDeclaration {
  return new PostgresDeclaration(
    [
      `CREATE SCHEMA "${schema}"`,
      `CREATE TABLE "${schema}".eve_mirror_sessions (
  session_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  parent_session_id TEXT,
  next_line INTEGER NOT NULL,
  status JSONB,
  ended BOOLEAN NOT NULL,
  epoch NUMERIC NOT NULL
)`,
      `CREATE TABLE "${schema}".eve_mirror_lines (
  session_id TEXT NOT NULL,
  line INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  event JSONB NOT NULL,
  PRIMARY KEY (session_id, line, idx)
)`,
      `CREATE TABLE "${schema}".eve_mirror_feed (
  id BIGSERIAL PRIMARY KEY,
  xid XID8 NOT NULL DEFAULT pg_current_xact_id(),
  event JSONB NOT NULL
)`,
    ],
    { name: '@deepagents/eve/mirror', ledgerSchema: schema },
  );
}
