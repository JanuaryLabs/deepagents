import { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';

// SQLite stores the text of each CREATE and @zukhruf/schema-drift compares
// its tokens, so a change of a token after an object name is drift.

export const declaration = new SqliteDeclaration(
  [
    `CREATE TABLE zukhruf_sandbox_uses (
    chat_id TEXT PRIMARY KEY,
    turn_id TEXT,
    used_at INTEGER NOT NULL
  )`,
  ],
  { name: '@deepagents/agent/sandbox-uses' },
);
