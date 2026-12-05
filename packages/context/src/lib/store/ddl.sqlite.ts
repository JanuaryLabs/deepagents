import type { Rows } from '@zukhruf/schema-drift';
import { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { transaction } from '@zukhruf/sqlite-transaction';
import type { DatabaseSync } from 'node:sqlite';

// Context store schema for SQLite: a DAG of messages with branches and
// checkpoints. SQLite stores the text of each CREATE and
// @zukhruf/schema-drift compares its tokens, so a change after an object name
// makes the object stale until the host applies the declaration again.

// Session-level PRAGMAs, run on each connection the store is given.
export const SETUP = `
PRAGMA synchronous = NORMAL;
PRAGMA cache_size = -64000;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 268435456;
`;

/**
 * The tables and indexes of the store. The host applies it with rows 'keep'
 * before the first store opens.
 */
export const declaration = new SqliteDeclaration(
  [
    // createdAt/updatedAt: DEFAULT for insert, inline SET for updates
    `CREATE TABLE chats (
  id TEXT PRIMARY KEY,
  userId TEXT NOT NULL,
  title TEXT,
  metadata TEXT,
  createdAt INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  updatedAt INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
)`,
    `CREATE INDEX idx_chats_updatedAt ON chats(updatedAt)`,
    `CREATE INDEX idx_chats_userId ON chats(userId)`,
    // Composite index for listChats(): WHERE userId = ? ORDER BY updatedAt DESC
    `CREATE INDEX idx_chats_userId_updatedAt ON chats(userId, updatedAt DESC)`,
    // Messages are the nodes of the DAG
    `CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  chatId TEXT NOT NULL,
  parentId TEXT,
  name TEXT NOT NULL,
  type TEXT,
  data TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  FOREIGN KEY (chatId) REFERENCES chats(id) ON DELETE CASCADE,
  FOREIGN KEY (parentId) REFERENCES messages(id)
)`,
    `CREATE INDEX idx_messages_chatId ON messages(chatId)`,
    `CREATE INDEX idx_messages_parentId ON messages(parentId)`,
    // Composite index for recursive CTE parent traversal in getMessageChain()
    `CREATE INDEX idx_messages_chatId_parentId ON messages(chatId, parentId)`,
    // Branches point to head messages
    `CREATE TABLE branches (
  id TEXT PRIMARY KEY,
  chatId TEXT NOT NULL,
  name TEXT NOT NULL,
  headMessageId TEXT,
  isActive INTEGER NOT NULL DEFAULT 0,
  createdAt INTEGER NOT NULL,
  FOREIGN KEY (chatId) REFERENCES chats(id) ON DELETE CASCADE,
  FOREIGN KEY (headMessageId) REFERENCES messages(id),
  UNIQUE(chatId, name)
)`,
    `CREATE INDEX idx_branches_chatId ON branches(chatId)`,
    // Composite index for getActiveBranch(): WHERE chatId = ? AND isActive = 1
    `CREATE INDEX idx_branches_chatId_isActive ON branches(chatId, isActive)`,
    // Deleting a message checks this foreign key; without the index the check
    // scans every chat's branches
    `CREATE INDEX idx_branches_headMessageId ON branches(headMessageId)`,
    // Checkpoints point to message nodes
    `CREATE TABLE checkpoints (
  id TEXT PRIMARY KEY,
  chatId TEXT NOT NULL,
  name TEXT NOT NULL,
  messageId TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  FOREIGN KEY (chatId) REFERENCES chats(id) ON DELETE CASCADE,
  FOREIGN KEY (messageId) REFERENCES messages(id),
  UNIQUE(chatId, name)
)`,
    `CREATE INDEX idx_checkpoints_chatId ON checkpoints(chatId)`,
    // Deleting a message checks this foreign key; without the index the check
    // scans every chat's checkpoints
    `CREATE INDEX idx_checkpoints_messageId ON checkpoints(messageId)`,
  ],
  { name: '@deepagents/context/store' },
);

/**
 * The FTS5 table for full-text search over message content. The store fills it
 * when it inserts a message, so it is derived data: a virtual table cannot keep
 * its rows, so the host applies this declaration with rows 'replace'.
 * messageId/chatId/name are UNINDEXED (stored but not searchable, used for
 * filtering/joining). Only 'content' is indexed for full-text search.
 *
 * FTS5 finds a row fast only by its rowid: a WHERE on an UNINDEXED column
 * scans every row of every chat. messages_fts_rowids keeps the rowid of each
 * message's row, so writing a message costs the same in a file of any size.
 */
const searchTables = new SqliteDeclaration(
  [
    `CREATE TABLE messages_fts_rowids (
  messageId TEXT PRIMARY KEY,
  ftsRowid INTEGER NOT NULL
) WITHOUT ROWID`,
    `CREATE VIRTUAL TABLE messages_fts USING fts5(
  messageId UNINDEXED,
  chatId UNINDEXED,
  name UNINDEXED,
  content,
  tokenize='porter unicode61'
)`,
  ],
  { name: '@deepagents/context/store-search' },
);

/**
 * The search tables, and the rowid of each search row that a release before
 * messages_fts_rowids wrote. Two writers of one message could each leave a
 * row under the old DELETE-then-INSERT, so the newest row of a message stays
 * and the others go.
 */
export const searchDeclaration = {
  check(database: DatabaseSync): void {
    searchTables.check(database);
  },
  apply(database: DatabaseSync, options: { readonly rows: Rows }): void {
    searchTables.apply(database, options);
    transaction(
      database,
      () => {
        database.exec(`
DELETE FROM messages_fts
  WHERE rowid NOT IN (SELECT max(rowid) FROM messages_fts GROUP BY messageId);
INSERT OR IGNORE INTO messages_fts_rowids (messageId, ftsRowid)
  SELECT messageId, rowid FROM messages_fts;
`);
      },
      { mode: 'immediate' },
    );
  },
};
