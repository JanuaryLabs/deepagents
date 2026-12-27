import { quoteIdentifier } from '@zukhruf/sql/postgres';

/**
 * The schema and table of admitted digests. The text is frozen: the ledger of
 * @zukhruf/schema-drift holds a checksum of each statement, so another quote
 * or space makes a live table stale, and its rows are copied.
 */
export function declaration(schema: string): {
  readonly name: string;
  readonly statements: readonly string[];
} {
  const at = quoteIdentifier(schema);
  return {
    name: '@deepagents/agent/admitted-messages',
    statements: [
      `CREATE SCHEMA ${at}`,
      `CREATE TABLE ${at}.zukhruf_admitted_messages (
  turn_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  digest TEXT NOT NULL
)`,
      `CREATE INDEX zukhruf_admitted_messages_chat
  ON ${at}.zukhruf_admitted_messages (chat_id)`,
    ],
  };
}
