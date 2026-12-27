import { quoteIdentifier } from '@zukhruf/sql/postgres';

/**
 * The schema and table of last uses. The text is frozen: the ledger of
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
    name: '@deepagents/agent/sandbox-uses',
    statements: [
      `CREATE SCHEMA ${at}`,
      `CREATE TABLE ${at}.zukhruf_sandbox_uses (
  chat_id TEXT PRIMARY KEY,
  turn_id TEXT,
  used_at BIGINT NOT NULL
)`,
    ],
  };
}
