import { SqlServerDeclaration } from '@zukhruf/schema-drift/sqlserver';

import { assertSqlIdentifier } from '../../sql-identifier.ts';

/**
 * The schema, tables and indexes of the SQL Server context store, with the
 * ledger of @zukhruf/schema-drift in the same schema. The host applies it with
 * rows 'keep' before the first store opens. The full-text catalog and index of
 * `messages_fts` are not in it: see `fullTextDDL`.
 */
export function declaration(schema: string): SqlServerDeclaration {
  assertSqlIdentifier(schema, 'schema');
  return new SqlServerDeclaration(
    [
      `CREATE SCHEMA [${schema}]`,
      `CREATE TABLE [${schema}].[chats] (
  id NVARCHAR(255) PRIMARY KEY,
  userId NVARCHAR(255) NOT NULL,
  title NVARCHAR(MAX),
  metadata NVARCHAR(MAX),
  createdAt BIGINT NOT NULL DEFAULT DATEDIFF_BIG(ms, '1970-01-01', GETUTCDATE()),
  updatedAt BIGINT NOT NULL DEFAULT DATEDIFF_BIG(ms, '1970-01-01', GETUTCDATE())
)`,
      `CREATE INDEX [idx_${schema}_chats_updatedAt] ON [${schema}].[chats](updatedAt)`,
      `CREATE INDEX [idx_${schema}_chats_userId] ON [${schema}].[chats](userId)`,
      `CREATE TABLE [${schema}].[messages] (
  id NVARCHAR(255) PRIMARY KEY,
  chatId NVARCHAR(255) NOT NULL,
  parentId NVARCHAR(255),
  name NVARCHAR(255) NOT NULL,
  type NVARCHAR(255),
  data NVARCHAR(MAX) NOT NULL,
  createdAt BIGINT NOT NULL,
  FOREIGN KEY (chatId) REFERENCES [${schema}].[chats](id) ON DELETE CASCADE,
  FOREIGN KEY (parentId) REFERENCES [${schema}].[messages](id)
)`,
      `CREATE INDEX [idx_${schema}_messages_chatId] ON [${schema}].[messages](chatId)`,
      `CREATE INDEX [idx_${schema}_messages_parentId] ON [${schema}].[messages](parentId)`,
      `CREATE INDEX [idx_${schema}_messages_chatId_parentId] ON [${schema}].[messages](chatId, parentId)`,
      `CREATE TABLE [${schema}].[branches] (
  id NVARCHAR(255) PRIMARY KEY,
  chatId NVARCHAR(255) NOT NULL,
  name NVARCHAR(255) NOT NULL,
  headMessageId NVARCHAR(255),
  isActive BIT NOT NULL DEFAULT 0,
  createdAt BIGINT NOT NULL,
  FOREIGN KEY (chatId) REFERENCES [${schema}].[chats](id) ON DELETE CASCADE,
  FOREIGN KEY (headMessageId) REFERENCES [${schema}].[messages](id),
  CONSTRAINT [UQ_${schema}_branches_chatId_name] UNIQUE(chatId, name)
)`,
      `CREATE INDEX [idx_${schema}_branches_chatId] ON [${schema}].[branches](chatId)`,
      `CREATE INDEX [idx_${schema}_branches_chatId_isActive] ON [${schema}].[branches](chatId, isActive)`,
      // Deleting a message checks this foreign key. Without the index the
      // check scans every chat's branches and waits on rows another chat
      // delete holds.
      `CREATE INDEX [idx_${schema}_branches_headMessageId] ON [${schema}].[branches](headMessageId)`,
      `CREATE TABLE [${schema}].[checkpoints] (
  id NVARCHAR(255) PRIMARY KEY,
  chatId NVARCHAR(255) NOT NULL,
  name NVARCHAR(255) NOT NULL,
  messageId NVARCHAR(255) NOT NULL,
  createdAt BIGINT NOT NULL,
  FOREIGN KEY (chatId) REFERENCES [${schema}].[chats](id) ON DELETE CASCADE,
  FOREIGN KEY (messageId) REFERENCES [${schema}].[messages](id),
  CONSTRAINT [UQ_${schema}_checkpoints_chatId_name] UNIQUE(chatId, name)
)`,
      `CREATE INDEX [idx_${schema}_checkpoints_chatId] ON [${schema}].[checkpoints](chatId)`,
      // Deleting a message checks this foreign key too, so it needs the same
      // index.
      `CREATE INDEX [idx_${schema}_checkpoints_messageId] ON [${schema}].[checkpoints](messageId)`,
      `CREATE TABLE [${schema}].[messages_fts] (
  messageId NVARCHAR(255) NOT NULL,
  chatId NVARCHAR(255) NOT NULL,
  name NVARCHAR(255) NOT NULL,
  content NVARCHAR(MAX) NOT NULL,
  CONSTRAINT [PK_${schema}_messages_fts] PRIMARY KEY (messageId),
  FOREIGN KEY (messageId) REFERENCES [${schema}].[messages](id) ON DELETE CASCADE
)`,
      `CREATE INDEX [idx_${schema}_messages_fts_chatId] ON [${schema}].[messages_fts](chatId)`,
    ],
    { name: '@deepagents/context/store', ledgerSchema: schema },
  );
}

/**
 * The full-text catalog and index of `messages_fts`, made when the server has
 * full-text search. @zukhruf/schema-drift declares no full-text catalog or
 * index, and full-text DDL cannot run inside a transaction, so the store runs
 * this batch when it opens, under the schema's DDL lock.
 */
export function fullTextDDL(schema: string): string {
  return `
IF SERVERPROPERTY('IsFullTextInstalled') = 1
BEGIN
  IF NOT EXISTS (SELECT * FROM sys.fulltext_catalogs WHERE name = '${schema}_context_store_catalog')
    CREATE FULLTEXT CATALOG [${schema}_context_store_catalog];

  IF NOT EXISTS (SELECT * FROM sys.fulltext_indexes WHERE object_id = OBJECT_ID('[${schema}].[messages_fts]'))
  BEGIN
    CREATE FULLTEXT INDEX ON [${schema}].[messages_fts](content)
      KEY INDEX [PK_${schema}_messages_fts]
      ON [${schema}_context_store_catalog]
      WITH STOPLIST = SYSTEM;
  END;
END;
`;
}
