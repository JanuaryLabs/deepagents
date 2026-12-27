import { quoteIdentifier } from '@zukhruf/sql/sqlserver';

/**
 * The schema, tables and indexes of the context store, with the full-text
 * catalog and index of `messages_fts`, which need Full-Text Search on the
 * server: without it the provision fails with SQL Server's error 7609. The
 * text is frozen: the ledger of @zukhruf/schema-drift holds a checksum of the
 * tokens of each statement, so another word, case of a word, quote or bracket
 * makes a live table stale, and its rows are copied. The spaces, line breaks
 * and comments between tokens are free.
 */
export function declaration(schema: string): {
  readonly name: string;
  readonly statements: readonly string[];
} {
  const at = quoteIdentifier(schema);
  const named = (kind: 'idx' | 'UQ' | 'PK', name: string): string =>
    quoteIdentifier(`${kind}_${schema}_${name}`);
  const catalog = quoteIdentifier(`${schema}_context_store_catalog`);
  return {
    name: '@deepagents/context/store',
    statements: [
      `CREATE SCHEMA ${at}`,
      `CREATE TABLE ${at}.[chats] (
  id NVARCHAR(255) PRIMARY KEY,
  userId NVARCHAR(255) NOT NULL,
  title NVARCHAR(MAX),
  metadata NVARCHAR(MAX),
  createdAt BIGINT NOT NULL DEFAULT DATEDIFF_BIG(ms, '1970-01-01', GETUTCDATE()),
  updatedAt BIGINT NOT NULL DEFAULT DATEDIFF_BIG(ms, '1970-01-01', GETUTCDATE())
)`,
      `CREATE INDEX ${named('idx', 'chats_updatedAt')} ON ${at}.[chats](updatedAt)`,
      `CREATE INDEX ${named('idx', 'chats_userId')} ON ${at}.[chats](userId)`,
      `CREATE TABLE ${at}.[messages] (
  id NVARCHAR(255) PRIMARY KEY,
  chatId NVARCHAR(255) NOT NULL,
  parentId NVARCHAR(255),
  name NVARCHAR(255) NOT NULL,
  type NVARCHAR(255),
  data NVARCHAR(MAX) NOT NULL,
  createdAt BIGINT NOT NULL,
  FOREIGN KEY (chatId) REFERENCES ${at}.[chats](id) ON DELETE CASCADE,
  FOREIGN KEY (parentId) REFERENCES ${at}.[messages](id)
)`,
      `CREATE INDEX ${named('idx', 'messages_chatId')} ON ${at}.[messages](chatId)`,
      `CREATE INDEX ${named('idx', 'messages_parentId')} ON ${at}.[messages](parentId)`,
      `CREATE INDEX ${named('idx', 'messages_chatId_parentId')} ON ${at}.[messages](chatId, parentId)`,
      `CREATE TABLE ${at}.[branches] (
  id NVARCHAR(255) PRIMARY KEY,
  chatId NVARCHAR(255) NOT NULL,
  name NVARCHAR(255) NOT NULL,
  headMessageId NVARCHAR(255),
  isActive BIT NOT NULL DEFAULT 0,
  createdAt BIGINT NOT NULL,
  FOREIGN KEY (chatId) REFERENCES ${at}.[chats](id) ON DELETE CASCADE,
  FOREIGN KEY (headMessageId) REFERENCES ${at}.[messages](id),
  CONSTRAINT ${named('UQ', 'branches_chatId_name')} UNIQUE(chatId, name)
)`,
      `CREATE INDEX ${named('idx', 'branches_chatId')} ON ${at}.[branches](chatId)`,
      `CREATE INDEX ${named('idx', 'branches_chatId_isActive')} ON ${at}.[branches](chatId, isActive)`,
      // Deleting a message checks this foreign key. Without the index the
      // check scans every chat's branches and waits on rows another chat
      // delete holds.
      `CREATE INDEX ${named('idx', 'branches_headMessageId')} ON ${at}.[branches](headMessageId)`,
      `CREATE TABLE ${at}.[checkpoints] (
  id NVARCHAR(255) PRIMARY KEY,
  chatId NVARCHAR(255) NOT NULL,
  name NVARCHAR(255) NOT NULL,
  messageId NVARCHAR(255) NOT NULL,
  createdAt BIGINT NOT NULL,
  FOREIGN KEY (chatId) REFERENCES ${at}.[chats](id) ON DELETE CASCADE,
  FOREIGN KEY (messageId) REFERENCES ${at}.[messages](id),
  CONSTRAINT ${named('UQ', 'checkpoints_chatId_name')} UNIQUE(chatId, name)
)`,
      `CREATE INDEX ${named('idx', 'checkpoints_chatId')} ON ${at}.[checkpoints](chatId)`,
      // Deleting a message checks this foreign key too, so it needs the same
      // index.
      `CREATE INDEX ${named('idx', 'checkpoints_messageId')} ON ${at}.[checkpoints](messageId)`,
      `CREATE TABLE ${at}.[messages_fts] (
  messageId NVARCHAR(255) NOT NULL,
  chatId NVARCHAR(255) NOT NULL,
  name NVARCHAR(255) NOT NULL,
  content NVARCHAR(MAX) NOT NULL,
  CONSTRAINT ${named('PK', 'messages_fts')} PRIMARY KEY (messageId),
  FOREIGN KEY (messageId) REFERENCES ${at}.[messages](id) ON DELETE CASCADE
)`,
      `CREATE INDEX ${named('idx', 'messages_fts_chatId')} ON ${at}.[messages_fts](chatId)`,
      `CREATE FULLTEXT CATALOG ${catalog}`,
      `CREATE FULLTEXT INDEX ON ${at}.[messages_fts](content)
  KEY INDEX ${named('PK', 'messages_fts')}
  ON ${catalog}
  WITH STOPLIST = SYSTEM`,
    ],
  };
}
