import { quoteIdentifier } from '@zukhruf/sql/postgres';

/** The channel that the triggers of the stream tables notify, in every schema: the payload names the schema. */
export const STREAM_CHANGES_CHANNEL = 'deepagents_stream_changes';

/**
 * The schema, tables and indexes of the stream store, with the functions and
 * triggers that notify `STREAM_CHANGES_CHANNEL` of new chunks and status
 * changes. The text is frozen: the ledger of @zukhruf/schema-drift holds a
 * checksum of the tokens of each statement, so another word, case of a word or
 * quote makes a live table stale, and its rows are copied. The spaces, line
 * breaks and comments between tokens are free, but not those in the body of a
 * function, which is one token.
 */
export function declaration(schema: string): {
  readonly name: string;
  readonly statements: readonly string[];
} {
  const at = quoteIdentifier(schema);
  return {
    name: '@deepagents/context/stream',
    statements: [
      `CREATE SCHEMA ${at}`,
      `CREATE TABLE ${at}."streams" (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  created_at BIGINT NOT NULL,
  started_at BIGINT,
  finished_at BIGINT,
  cancel_requested_at BIGINT,
  error TEXT
)`,
      `CREATE TABLE ${at}."stream_chunks" (
  stream_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  data JSONB NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (stream_id, seq),
  FOREIGN KEY (stream_id) REFERENCES ${at}."streams"(id) ON DELETE CASCADE
)`,
      `CREATE INDEX "idx_streams_created_at_id"
  ON ${at}."streams"(created_at, id)`,
      `CREATE INDEX "idx_streams_status_created_at_id"
  ON ${at}."streams"(status, created_at, id)`,
      `CREATE FUNCTION ${at}."notify_stream_chunks_insert"()
RETURNS TRIGGER AS $$
DECLARE
  changed_stream_id TEXT;
BEGIN
  FOR changed_stream_id IN
    SELECT DISTINCT stream_id FROM new_rows
  LOOP
    PERFORM pg_notify(
      '${STREAM_CHANGES_CHANNEL}',
      json_build_object(
        'schema', TG_TABLE_SCHEMA,
        'streamId', changed_stream_id,
        'kind', 'chunks'
      )::text
    );
  END LOOP;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql`,
      `CREATE TRIGGER "stream_chunks_notify_insert"
AFTER INSERT ON ${at}."stream_chunks"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION ${at}."notify_stream_chunks_insert"()`,
      `CREATE FUNCTION ${at}."notify_stream_status_update"()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.status IS DISTINCT FROM NEW.status THEN
    PERFORM pg_notify(
      '${STREAM_CHANGES_CHANNEL}',
      json_build_object(
        'schema', TG_TABLE_SCHEMA,
        'streamId', NEW.id,
        'kind', 'status'
      )::text
    );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql`,
      `CREATE TRIGGER "streams_notify_status_update"
AFTER UPDATE OF status ON ${at}."streams"
FOR EACH ROW
EXECUTE FUNCTION ${at}."notify_stream_status_update"()`,
    ],
  };
}
