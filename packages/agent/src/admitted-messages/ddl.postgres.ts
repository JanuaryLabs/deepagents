import { quoteIdentifier } from '@zukhruf/sql/postgres';

/**
 * The schema and table of admitted digests. The text is frozen: the ledger of
 * @zukhruf/schema-drift holds a checksum of the tokens of each statement, so
 * another word, case of a word or quote makes a live table stale, and its rows
 * are copied. The spaces, line breaks and comments between tokens are free.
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
