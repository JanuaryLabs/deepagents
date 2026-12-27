/**
 * The table of admitted digests on SQLite. SQLite stores the text of each
 * CREATE and @zukhruf/schema-drift compares its tokens, so a change after an
 * object name makes the table of a live file stale, and its rows are copied.
 */
export const declaration: {
  readonly name: string;
  readonly statements: readonly string[];
} = {
  name: '@deepagents/agent/admitted-messages',
  statements: [
    `CREATE TABLE zukhruf_admitted_messages (
    turn_id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    digest TEXT NOT NULL
  )`,
    `CREATE INDEX zukhruf_admitted_messages_chat
    ON zukhruf_admitted_messages (chat_id)`,
  ],
};
