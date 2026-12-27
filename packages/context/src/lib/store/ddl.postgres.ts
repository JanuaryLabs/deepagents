import { quoteIdentifier } from '@zukhruf/sql/postgres';

/**
 * The schema, tables and indexes of the context store. The text is frozen: the
 * ledger of @zukhruf/schema-drift holds a checksum of the tokens of each
 * statement, so another word, case of a word or quote makes a live table
 * stale, and its rows are copied. The spaces, line breaks and comments between
 * tokens are free.
 * `messages_fts.content_vector` is a generated column, so a write of `content`
 * keeps the search vector current.
 */
export function declaration(schema: string): {
  readonly name: string;
  readonly statements: readonly string[];
} {
  const at = quoteIdentifier(schema);
  return {
    name: '@deepagents/context/store',
    statements: [
      `CREATE SCHEMA ${at}`,
      `CREATE TABLE ${at}."chats" (
  id TEXT PRIMARY KEY,
  userId TEXT NOT NULL,
  title TEXT,
  metadata JSONB,
  createdAt BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
  updatedAt BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
)`,
      `CREATE INDEX "idx_chats_updatedAt" ON ${at}."chats"(updatedAt)`,
      `CREATE INDEX "idx_chats_userId" ON ${at}."chats"(userId)`,
      `CREATE INDEX "idx_chats_metadata" ON ${at}."chats" USING GIN (metadata)`,
      `CREATE TABLE ${at}."messages" (
  id TEXT PRIMARY KEY,
  chatId TEXT NOT NULL,
  parentId TEXT,
  name TEXT NOT NULL,
  type TEXT,
  data JSON NOT NULL,
  createdAt BIGINT NOT NULL,
  FOREIGN KEY (chatId) REFERENCES ${at}."chats"(id) ON DELETE CASCADE,
  FOREIGN KEY (parentId) REFERENCES ${at}."messages"(id)
)`,
      `CREATE INDEX "idx_messages_chatId" ON ${at}."messages"(chatId)`,
      `CREATE INDEX "idx_messages_parentId" ON ${at}."messages"(parentId)`,
      `CREATE TABLE ${at}."branches" (
  id TEXT PRIMARY KEY,
  chatId TEXT NOT NULL,
  name TEXT NOT NULL,
  headMessageId TEXT,
  isActive BOOLEAN NOT NULL DEFAULT FALSE,
  createdAt BIGINT NOT NULL,
  FOREIGN KEY (chatId) REFERENCES ${at}."chats"(id) ON DELETE CASCADE,
  FOREIGN KEY (headMessageId) REFERENCES ${at}."messages"(id),
  UNIQUE(chatId, name)
)`,
      `CREATE INDEX "idx_branches_chatId" ON ${at}."branches"(chatId)`,
      `CREATE INDEX "idx_branches_headMessageId" ON ${at}."branches"(headMessageId)`,
      `CREATE TABLE ${at}."checkpoints" (
  id TEXT PRIMARY KEY,
  chatId TEXT NOT NULL,
  name TEXT NOT NULL,
  messageId TEXT NOT NULL,
  createdAt BIGINT NOT NULL,
  FOREIGN KEY (chatId) REFERENCES ${at}."chats"(id) ON DELETE CASCADE,
  FOREIGN KEY (messageId) REFERENCES ${at}."messages"(id),
  UNIQUE(chatId, name)
)`,
      `CREATE INDEX "idx_checkpoints_chatId" ON ${at}."checkpoints"(chatId)`,
      `CREATE INDEX "idx_checkpoints_messageId" ON ${at}."checkpoints"(messageId)`,
      `CREATE TABLE ${at}."messages_fts" (
  messageId TEXT PRIMARY KEY REFERENCES ${at}."messages"(id) ON DELETE CASCADE,
  chatId TEXT NOT NULL,
  name TEXT NOT NULL,
  content TEXT NOT NULL,
  content_vector TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', content)) STORED
)`,
      `CREATE INDEX "idx_messages_fts_vector" ON ${at}."messages_fts" USING GIN(content_vector)`,
      `CREATE INDEX "idx_messages_fts_chatId" ON ${at}."messages_fts"(chatId)`,
    ],
  };
}
