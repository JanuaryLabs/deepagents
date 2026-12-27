/**
 * The table of last uses on SQLite. SQLite stores the text of each CREATE and
 * @zukhruf/schema-drift compares its tokens, so a change after an object name
 * makes the table of a live file stale, and its rows are copied.
 */
export const declaration: {
  readonly name: string;
  readonly statements: readonly string[];
} = {
  name: '@deepagents/agent/sandbox-uses',
  statements: [
    `CREATE TABLE zukhruf_sandbox_uses (
    chat_id TEXT PRIMARY KEY,
    turn_id TEXT,
    used_at INTEGER NOT NULL
  )`,
  ],
};
