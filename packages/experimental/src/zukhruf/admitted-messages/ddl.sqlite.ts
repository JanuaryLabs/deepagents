import { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';

// SQLite stores the text of each CREATE and @zukhruf/schema-drift compares
// its tokens, so a change of a token after an object name is drift.

export const declaration = new SqliteDeclaration(
  [
    `CREATE TABLE zukhruf_admitted_messages (
    turn_id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    digest TEXT NOT NULL
  )`,
    `CREATE INDEX zukhruf_admitted_messages_chat
    ON zukhruf_admitted_messages (chat_id)`,
  ],
  { name: '@deepagents/experimental/admitted-messages' },
);
