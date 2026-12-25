import { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';

/** The mirror's registry, lines, turns, team children, admitted messages, outbox and feed in `schema`, with the ledger of schema-drift in the same schema. */
export function declaration(schema: string): PostgresDeclaration {
  return new PostgresDeclaration(
    [
      `CREATE SCHEMA "${schema}"`,
      `CREATE TABLE "${schema}".eve_mirror_sessions (
  session_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  tree_id TEXT NOT NULL,
  parent_session_id TEXT,
  next_line INTEGER NOT NULL,
  status JSONB,
  ended BOOLEAN NOT NULL,
  epoch NUMERIC NOT NULL,
  superseding TEXT
)`,
      `CREATE TABLE "${schema}".eve_mirror_lines (
  session_id TEXT NOT NULL,
  line INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  event JSONB NOT NULL,
  PRIMARY KEY (session_id, line, idx)
)`,
      `CREATE TABLE "${schema}".eve_mirror_turns (
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  agent_turn_id TEXT NOT NULL,
  line INTEGER NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  PRIMARY KEY (session_id, turn_id)
)`,
      `CREATE TABLE "${schema}".eve_mirror_team_children (
  session_id TEXT PRIMARY KEY,
  tree_id TEXT NOT NULL,
  path TEXT NOT NULL,
  UNIQUE (tree_id, path)
)`,
      `CREATE TABLE "${schema}".eve_mirror_messages (
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  turn_id TEXT,
  uploads JSONB,
  PRIMARY KEY (session_id, message_id)
)`,
      `CREATE TABLE "${schema}".eve_mirror_outbox (
  session_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL,
  content JSONB NOT NULL,
  from_line INTEGER NOT NULL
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
