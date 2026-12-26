-- A zukhruf.sqlite that @deepagents/agent@7.122.3 made and filled: one chat with
-- one message, and one row in each other store: a finished stream with its chunk, a
-- mail, a deleted conversation and an admitted message. The stores of 7.122.3 wrote
-- these rows. Only the turn that waits in the outbox is written by hand, in the shape
-- that its TurnOutbox.add writes.
CREATE TABLE chats (
  id TEXT PRIMARY KEY,
  userId TEXT NOT NULL,
  title TEXT,
  metadata TEXT,
  createdAt INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  updatedAt INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
);
CREATE INDEX idx_chats_updatedAt ON chats(updatedAt);
CREATE INDEX idx_chats_userId ON chats(userId);
CREATE INDEX idx_chats_userId_updatedAt ON chats(userId, updatedAt DESC);
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  chatId TEXT NOT NULL,
  parentId TEXT,
  name TEXT NOT NULL,
  type TEXT,
  data TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  FOREIGN KEY (chatId) REFERENCES chats(id) ON DELETE CASCADE,
  FOREIGN KEY (parentId) REFERENCES messages(id)
);
CREATE INDEX idx_messages_chatId ON messages(chatId);
CREATE INDEX idx_messages_parentId ON messages(parentId);
CREATE INDEX idx_messages_chatId_parentId ON messages(chatId, parentId);
CREATE TABLE branches (
  id TEXT PRIMARY KEY,
  chatId TEXT NOT NULL,
  name TEXT NOT NULL,
  headMessageId TEXT,
  isActive INTEGER NOT NULL DEFAULT 0,
  createdAt INTEGER NOT NULL,
  FOREIGN KEY (chatId) REFERENCES chats(id) ON DELETE CASCADE,
  FOREIGN KEY (headMessageId) REFERENCES messages(id),
  UNIQUE(chatId, name)
);
CREATE INDEX idx_branches_chatId ON branches(chatId);
CREATE INDEX idx_branches_chatId_isActive ON branches(chatId, isActive);
CREATE INDEX idx_branches_headMessageId ON branches(headMessageId);
CREATE TABLE checkpoints (
  id TEXT PRIMARY KEY,
  chatId TEXT NOT NULL,
  name TEXT NOT NULL,
  messageId TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  FOREIGN KEY (chatId) REFERENCES chats(id) ON DELETE CASCADE,
  FOREIGN KEY (messageId) REFERENCES messages(id),
  UNIQUE(chatId, name)
);
CREATE INDEX idx_checkpoints_chatId ON checkpoints(chatId);
CREATE INDEX idx_checkpoints_messageId ON checkpoints(messageId);
CREATE TABLE streams (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK(status IN ('queued','running','completed','failed','cancelled')),
  createdAt INTEGER NOT NULL,
  startedAt INTEGER,
  finishedAt INTEGER,
  cancelRequestedAt INTEGER,
  error TEXT
);
CREATE TABLE stream_chunks (
  streamId TEXT NOT NULL,
  seq INTEGER NOT NULL,
  data TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  PRIMARY KEY (streamId, seq),
  FOREIGN KEY (streamId) REFERENCES streams(id) ON DELETE CASCADE
);
CREATE INDEX idx_streams_created_at_id
  ON streams(createdAt, id);
CREATE INDEX idx_streams_status_created_at_id
  ON streams(status, createdAt, id);
CREATE TABLE zukhruf_mailbox_items (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    recipient_chat_id TEXT NOT NULL,
    recipient_user_id TEXT NOT NULL,
    communication TEXT NOT NULL
  );
CREATE TABLE zukhruf_mailbox_activity (
    recipient_chat_id TEXT NOT NULL,
    recipient_user_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    PRIMARY KEY (recipient_chat_id, recipient_user_id)
  );
CREATE TABLE zukhruf_mailbox_consumed_terminal_ids (
    communication_id TEXT PRIMARY KEY
  );
CREATE INDEX zukhruf_mailbox_recipient_sequence
    ON zukhruf_mailbox_items (
      recipient_chat_id,
      recipient_user_id,
      sequence
    );
CREATE UNIQUE INDEX zukhruf_mailbox_communication_id
    ON zukhruf_mailbox_items (
      json_extract(communication, '$.id')
    );
CREATE TABLE zukhruf_deleted_conversations (
    chat_id TEXT PRIMARY KEY,
    deleted_at INTEGER NOT NULL
  );
CREATE TABLE zukhruf_admitted_messages (
    turn_id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    digest TEXT NOT NULL
  );
CREATE INDEX zukhruf_admitted_messages_chat
    ON zukhruf_admitted_messages (chat_id);
CREATE TABLE zukhruf_turn_outbox (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL UNIQUE,
    chat_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    stream_id TEXT NOT NULL,
    turn TEXT NOT NULL
  );
CREATE INDEX zukhruf_turn_outbox_conversation
    ON zukhruf_turn_outbox (chat_id, user_id, sequence);
CREATE TABLE zukhruf_settle_outbox (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL UNIQUE,
    queue TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    intent TEXT NOT NULL
  );
CREATE TABLE zukhruf_wake_outbox (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL UNIQUE,
    queue TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    run_at INTEGER NOT NULL,
    data TEXT NOT NULL
  );
CREATE TABLE zukhruf_schema_drift (name TEXT NOT NULL COLLATE NOCASE, kind TEXT NOT NULL, owner TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ')), PRIMARY KEY (kind, name)) STRICT, WITHOUT ROWID;
CREATE TABLE messages_fts_rowids (
  messageId TEXT PRIMARY KEY,
  ftsRowid INTEGER NOT NULL
) WITHOUT ROWID;
CREATE VIRTUAL TABLE messages_fts USING fts5(
  messageId UNINDEXED,
  chatId UNINDEXED,
  name UNINDEXED,
  content,
  tokenize='porter unicode61'
);
INSERT INTO chats (id, userId, title, metadata, createdAt, updatedAt) VALUES ('child', 'user-1', NULL, NULL, 1798324696000, 1798324696000);
INSERT INTO messages (id, chatId, parentId, name, type, data, createdAt) VALUES ('old-message', 'child', NULL, 'user', NULL, '"harbour"', 1767225600000);
INSERT INTO branches (id, chatId, name, headMessageId, isActive, createdAt) VALUES ('d0da5a66-74a3-4210-92be-657f714e6b1b', 'child', 'main', 'old-message', 1, 1798324696386);
INSERT INTO streams (id, status, createdAt, startedAt, finishedAt, cancelRequestedAt, error) VALUES ('turn/child#0', 'completed', 1767225600000, 1767225600000, 1767225600000, NULL, NULL);
INSERT INTO stream_chunks (streamId, seq, data, createdAt) VALUES ('turn/child#0', 0, '{"type":"text-delta","id":"text-1","delta":"harbour"}', 1767225600000);
INSERT INTO zukhruf_mailbox_items (sequence, recipient_chat_id, recipient_user_id, communication) VALUES (1, 'child', 'user-1', '{"id":"old-mail","type":"MESSAGE","author":{"chatId":"root","userId":"user-1"},"recipient":{"chatId":"child","userId":"user-1"},"otherRecipients":[],"content":"the pier is open","triggerTurn":false}');
INSERT INTO zukhruf_deleted_conversations (chat_id, deleted_at) VALUES ('deleted', 1767225600000);
INSERT INTO zukhruf_admitted_messages (turn_id, chat_id, digest) VALUES ('turn/child#0', 'child', '48427463f9a2efcbd12444d1c0eecc569881ae8843dc269850a80afa296dba8b');
INSERT INTO zukhruf_turn_outbox (sequence, job_id, chat_id, user_id, stream_id, turn) VALUES (1, '019b76da-a800-7000-8000-000000000001', 'child', 'user-1', 'turn/child#1', '{"kind":"message","streamId":"turn/child#1","chatId":"child","userId":"user-1","message":{"id":"child-task","role":"user","parts":[{"type":"text","text":"new task"}]},"trigger":"submit-message","elements":[]}');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('idx_branches_chatId', 'index', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('idx_branches_chatId_isActive', 'index', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('idx_branches_headMessageId', 'index', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('idx_chats_updatedAt', 'index', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('idx_chats_userId', 'index', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('idx_chats_userId_updatedAt', 'index', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('idx_checkpoints_chatId', 'index', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('idx_checkpoints_messageId', 'index', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('idx_messages_chatId', 'index', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('idx_messages_chatId_parentId', 'index', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('idx_messages_parentId', 'index', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('idx_streams_created_at_id', 'index', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('idx_streams_status_created_at_id', 'index', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('zukhruf_admitted_messages_chat', 'index', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('zukhruf_mailbox_communication_id', 'index', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('zukhruf_mailbox_recipient_sequence', 'index', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('zukhruf_turn_outbox_conversation', 'index', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('branches', 'table', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('chats', 'table', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('checkpoints', 'table', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('messages', 'table', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('messages_fts_rowids', 'table', '@deepagents/context/store-search', '2026-12-26T22:38:15.145Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('stream_chunks', 'table', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('streams', 'table', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('zukhruf_admitted_messages', 'table', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('zukhruf_deleted_conversations', 'table', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('zukhruf_mailbox_activity', 'table', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('zukhruf_mailbox_consumed_terminal_ids', 'table', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('zukhruf_mailbox_items', 'table', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('zukhruf_settle_outbox', 'table', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('zukhruf_turn_outbox', 'table', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('zukhruf_wake_outbox', 'table', '@deepagents/agent/embedded-agent-storage', '2026-12-26T22:38:15.144Z');
INSERT INTO zukhruf_schema_drift (name, kind, owner, applied_at) VALUES ('messages_fts', 'virtual table', '@deepagents/context/store-search', '2026-12-26T22:38:15.145Z');
INSERT INTO messages_fts_rowids (messageId, ftsRowid) VALUES ('old-message', 1);
INSERT INTO messages_fts (rowid, messageId, chatId, name, content) VALUES (1, 'old-message', 'child', 'user', 'harbour');
