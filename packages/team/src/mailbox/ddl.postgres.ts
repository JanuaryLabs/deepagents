import { quoteIdentifier } from '@zukhruf/sql/postgres';

/**
 * The schema, tables and index of the mailbox. The text is frozen: the ledger
 * of @zukhruf/schema-drift holds a checksum of the tokens of each statement,
 * so another word, case of a word or quote makes a live table stale, and its
 * rows are copied. The spaces, line breaks and comments between tokens are
 * free.
 */
export function declaration(schema: string): {
  readonly name: string;
  readonly statements: readonly string[];
} {
  const at = quoteIdentifier(schema);
  return {
    name: '@deepagents/agent/mailbox',
    statements: [
      `CREATE SCHEMA ${at}`,
      `CREATE TABLE ${at}.zukhruf_mailbox_items (
  sequence BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  communication_id TEXT NOT NULL UNIQUE,
  recipient_chat_id TEXT NOT NULL,
  recipient_user_id TEXT NOT NULL,
  communication JSONB NOT NULL
)`,
      `CREATE INDEX zukhruf_mailbox_recipient_sequence
  ON ${at}.zukhruf_mailbox_items (recipient_chat_id, recipient_user_id, sequence)`,
      `CREATE TABLE ${at}.zukhruf_mailbox_activity (
  recipient_chat_id TEXT NOT NULL,
  recipient_user_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  PRIMARY KEY (recipient_chat_id, recipient_user_id)
)`,
      `CREATE TABLE ${at}.zukhruf_mailbox_consumed_terminal_ids (
  communication_id TEXT PRIMARY KEY
)`,
    ],
  };
}
