/**
 * The tables and indexes of the mailbox on SQLite. SQLite stores the text of
 * each CREATE and @zukhruf/schema-drift compares its tokens, so a change after
 * an object name makes the object of a live file stale, and its rows are
 * copied.
 */
export const declaration: {
  readonly name: string;
  readonly statements: readonly string[];
} = {
  name: '@deepagents/agent/mailbox',
  statements: [
    `CREATE TABLE zukhruf_mailbox_items (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    recipient_chat_id TEXT NOT NULL,
    recipient_user_id TEXT NOT NULL,
    communication TEXT NOT NULL
  )`,
    `CREATE TABLE zukhruf_mailbox_activity (
    recipient_chat_id TEXT NOT NULL,
    recipient_user_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    PRIMARY KEY (recipient_chat_id, recipient_user_id)
  )`,
    `CREATE TABLE zukhruf_mailbox_consumed_terminal_ids (
    communication_id TEXT PRIMARY KEY
  )`,
    `CREATE INDEX zukhruf_mailbox_recipient_sequence
    ON zukhruf_mailbox_items (
      recipient_chat_id,
      recipient_user_id,
      sequence
    )`,
    // enqueue relies on this index through INSERT OR IGNORE.
    `CREATE UNIQUE INDEX zukhruf_mailbox_communication_id
    ON zukhruf_mailbox_items (
      json_extract(communication, '$.id')
    )`,
  ],
};
