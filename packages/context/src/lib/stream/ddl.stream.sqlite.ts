import { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';

// Stream store schema for SQLite. SQLite stores the text of each CREATE and
// @zukhruf/schema-drift compares its tokens, so a change after an object name
// makes the object stale until the host applies the declaration again.

// Session-level PRAGMAs, run on each connection the store is given.
export const SETUP = `
PRAGMA synchronous = NORMAL;
`;

/**
 * The tables and indexes of the stream store. The host applies it with rows
 * 'keep' before the first store opens.
 */
export const declaration = new SqliteDeclaration(
  [
    `CREATE TABLE streams (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK(status IN ('queued','running','completed','failed','cancelled')),
  createdAt INTEGER NOT NULL,
  startedAt INTEGER,
  finishedAt INTEGER,
  cancelRequestedAt INTEGER,
  error TEXT
)`,
    `CREATE TABLE stream_chunks (
  streamId TEXT NOT NULL,
  seq INTEGER NOT NULL,
  data TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  PRIMARY KEY (streamId, seq),
  FOREIGN KEY (streamId) REFERENCES streams(id) ON DELETE CASCADE
)`,
    // Supports ordered listing across all streams.
    `CREATE INDEX idx_streams_created_at_id
  ON streams(createdAt, id)`,
    // Supports status-filtered ordered listing (e.g. running streams).
    `CREATE INDEX idx_streams_status_created_at_id
  ON streams(status, createdAt, id)`,
  ],
  { name: '@deepagents/context/stream' },
);
