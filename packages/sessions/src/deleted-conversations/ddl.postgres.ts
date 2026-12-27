import { quoteIdentifier } from '@zukhruf/sql/postgres';

/**
 * The schema and table of tombstones. The text is frozen: the ledger of
 * @zukhruf/schema-drift holds a checksum of each statement, so another quote
 * or space makes a live table stale, and its rows are copied.
 */
export function declaration(schema: string): {
  readonly name: string;
  readonly statements: readonly string[];
} {
  const at = quoteIdentifier(schema);
  return {
    name: '@deepagents/agent/deleted-conversations',
    statements: [
      `CREATE SCHEMA ${at}`,
      `CREATE TABLE ${at}.zukhruf_deleted_conversations (
  chat_id TEXT PRIMARY KEY,
  deleted_at BIGINT NOT NULL
)`,
    ],
  };
}
