/**
 * The table of tombstones on SQLite. SQLite stores the text of each CREATE and
 * @zukhruf/schema-drift compares its tokens, so a change after an object name
 * makes the table of a live file stale, and its rows are copied.
 */
export const declaration: {
  readonly name: string;
  readonly statements: readonly string[];
} = {
  name: '@deepagents/agent/deleted-conversations',
  statements: [
    `CREATE TABLE zukhruf_deleted_conversations (
    chat_id TEXT PRIMARY KEY,
    deleted_at INTEGER NOT NULL
  )`,
  ],
};
