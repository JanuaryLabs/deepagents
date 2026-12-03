import { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';

import { assertSqlIdentifier } from '../sql-identifier.ts';

/**
 * The schema, tables and indexes of the Postgres context store, with the
 * ledger of @zukhruf/schema-drift in the same schema. The host applies it with
 * rows 'keep' before the first store opens. `messages_fts.content_vector` is a
 * generated column, so a write of `content` keeps the search vector current.
 */
export function declaration(schema: string): PostgresDeclaration {
  assertSqlIdentifier(schema, 'schema');
  return new PostgresDeclaration(
    [
      `CREATE SCHEMA "${schema}"`,
      `CREATE TABLE "${schema}"."chats" (
  id TEXT PRIMARY KEY,
  userId TEXT NOT NULL,
  title TEXT,
  metadata JSONB,
  createdAt BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
  updatedAt BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
)`,
      `CREATE INDEX "idx_chats_updatedAt" ON "${schema}"."chats"(updatedAt)`,
      `CREATE INDEX "idx_chats_userId" ON "${schema}"."chats"(userId)`,
      `CREATE INDEX "idx_chats_metadata" ON "${schema}"."chats" USING GIN (metadata)`,
      `CREATE TABLE "${schema}"."messages" (
  id TEXT PRIMARY KEY,
  chatId TEXT NOT NULL,
  parentId TEXT,
  name TEXT NOT NULL,
  type TEXT,
  data JSONB NOT NULL,
  createdAt BIGINT NOT NULL,
  FOREIGN KEY (chatId) REFERENCES "${schema}"."chats"(id) ON DELETE CASCADE,
  FOREIGN KEY (parentId) REFERENCES "${schema}"."messages"(id)
)`,
      `CREATE INDEX "idx_messages_chatId" ON "${schema}"."messages"(chatId)`,
      `CREATE INDEX "idx_messages_parentId" ON "${schema}"."messages"(parentId)`,
      `CREATE TABLE "${schema}"."branches" (
  id TEXT PRIMARY KEY,
  chatId TEXT NOT NULL,
  name TEXT NOT NULL,
  headMessageId TEXT,
  isActive BOOLEAN NOT NULL DEFAULT FALSE,
  createdAt BIGINT NOT NULL,
  FOREIGN KEY (chatId) REFERENCES "${schema}"."chats"(id) ON DELETE CASCADE,
  FOREIGN KEY (headMessageId) REFERENCES "${schema}"."messages"(id),
  UNIQUE(chatId, name)
)`,
      `CREATE INDEX "idx_branches_chatId" ON "${schema}"."branches"(chatId)`,
      `CREATE INDEX "idx_branches_headMessageId" ON "${schema}"."branches"(headMessageId)`,
      `CREATE TABLE "${schema}"."checkpoints" (
  id TEXT PRIMARY KEY,
  chatId TEXT NOT NULL,
  name TEXT NOT NULL,
  messageId TEXT NOT NULL,
  createdAt BIGINT NOT NULL,
  FOREIGN KEY (chatId) REFERENCES "${schema}"."chats"(id) ON DELETE CASCADE,
  FOREIGN KEY (messageId) REFERENCES "${schema}"."messages"(id),
  UNIQUE(chatId, name)
)`,
      `CREATE INDEX "idx_checkpoints_chatId" ON "${schema}"."checkpoints"(chatId)`,
      `CREATE INDEX "idx_checkpoints_messageId" ON "${schema}"."checkpoints"(messageId)`,
      `CREATE TABLE "${schema}"."messages_fts" (
  messageId TEXT PRIMARY KEY REFERENCES "${schema}"."messages"(id) ON DELETE CASCADE,
  chatId TEXT NOT NULL,
  name TEXT NOT NULL,
  content TEXT NOT NULL,
  content_vector TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', content)) STORED
)`,
      `CREATE INDEX "idx_messages_fts_vector" ON "${schema}"."messages_fts" USING GIN(content_vector)`,
      `CREATE INDEX "idx_messages_fts_chatId" ON "${schema}"."messages_fts"(chatId)`,
    ],
    { name: '@deepagents/context/store', ledgerSchema: schema },
  );
}
