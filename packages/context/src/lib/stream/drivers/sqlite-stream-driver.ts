import type { SqliteDatabase } from '@zukhruf/database/sqlite';
import { transaction } from '@zukhruf/sqlite-transaction';
import type { DatabaseSync, SQLInputValue, SQLTagStore } from 'node:sqlite';
import { z } from 'zod';

import { parseJson } from '../../store/columns.ts';
import { declaration } from '../ddl.stream.sqlite.ts';
import { streamStatus } from '../rows.ts';
import type {
  ListStreamIdsOptions,
  StreamChunkData,
  StreamData,
  StreamStatus,
  StreamUpdate,
  StreamUpdateResult,
  StreamUpdater,
} from '../stream-data.ts';
import {
  type Signal,
  type StoredChunk,
  type StreamDriver,
  type StreamEnd,
  type StreamTransition,
  assignments,
} from './stream-driver.ts';

// Row shapes as node:sqlite returns them for ddl.stream.sqlite.ts.

const streamRow = z.object({
  id: z.string(),
  status: streamStatus,
  createdAt: z.number(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
  cancelRequestedAt: z.number().nullable(),
  error: z.string().nullable(),
}) satisfies z.ZodType<StreamData>;

const statusRow = z.object({ status: streamStatus });

const idRow = z.object({ id: z.string() });

const chunkRow = z.object({
  streamId: z.string(),
  seq: z.number(),
  data: z.string().transform(parseJson),
  createdAt: z.number(),
}) satisfies z.ZodType<StoredChunk>;

const COLUMNS: readonly (readonly [keyof StreamUpdate, string])[] = [
  ['status', 'status'],
  ['startedAt', 'startedAt'],
  ['finishedAt', 'finishedAt'],
  ['cancelRequestedAt', 'cancelRequestedAt'],
  ['error', 'error'],
];

/**
 * The arguments of one tag-store call, for a write whose result nobody reads.
 * The tag store caches the statement and prepares it again when the host
 * reopens the database, which a StatementSync kept here would not survive.
 * The same function is in ../../store/drivers/sqlite-context-driver.ts.
 */
function statement(
  strings: TemplateStringsArray,
  ...values: SQLInputValue[]
): [TemplateStringsArray, ...SQLInputValue[]] {
  return [strings, ...values];
}

/**
 * The SQL of the stream store on SQLite. No method awaits, so its SQL has run
 * when its call returns. A write of several statements is an immediate
 * transaction, or a savepoint inside the one that the host has open.
 */
export class SqliteStreamDriver implements StreamDriver {
  readonly #database: SqliteDatabase;
  readonly #db: DatabaseSync;
  readonly #sql: SQLTagStore;

  constructor(database: SqliteDatabase) {
    this.#database = database;
    this.#db = database.connection;
    this.#sql = this.#db.createTagStore();
  }

  provision(signal: Signal): undefined {
    this.#database.provision(declaration, { rows: 'keep', signal });
  }

  async createStream(stream: StreamData): Promise<void> {
    this.#insert(stream);
  }

  async registerStream(
    stream: StreamData,
  ): Promise<{ stream: StreamData; created: boolean } | undefined> {
    const created = streamRow.optional().parse(
      this.#sql
        .get`INSERT INTO streams (id, status, createdAt, startedAt, finishedAt, cancelRequestedAt, error)
       VALUES (${stream.id}, ${stream.status}, ${stream.createdAt}, ${stream.startedAt}, ${stream.finishedAt}, ${stream.cancelRequestedAt}, ${stream.error})
       ON CONFLICT(id) DO NOTHING
       RETURNING *`,
    );
    if (created !== undefined) return { stream: created, created: true };
    const existing = this.#stream(stream.id);
    return existing === undefined
      ? undefined
      : { stream: existing, created: false };
  }

  async getStream(streamId: string): Promise<StreamData | undefined> {
    return this.#stream(streamId);
  }

  async getStreamStatus(streamId: string): Promise<StreamStatus | undefined> {
    return this.#status(streamId);
  }

  async listStreamIds(options: ListStreamIdsOptions): Promise<string[]> {
    const status = options.status ?? null;
    const prefix = options.prefix ?? '';
    const rows = z.array(idRow).parse(
      this.#sql.all`SELECT id FROM streams
          WHERE (${status} IS NULL OR status = ${status})
            AND substr(id, 1, length(${prefix})) = ${prefix}
          ORDER BY createdAt ASC, id ASC`,
    );
    return rows.map((row) => row.id);
  }

  async updateStream(
    streamId: string,
    update: StreamUpdater,
  ): Promise<StreamUpdateResult | undefined> {
    return this.#write(() => {
      const stream = this.#stream(streamId);
      if (stream === undefined) return undefined;
      const set = assignments(update(stream) ?? {}, COLUMNS);
      if (set.length === 0) return { stream, updated: false };
      const updated = streamRow.parse(
        this.#db
          .prepare(
            `UPDATE streams SET ${set.map(({ column }) => `${column} = ?`).join(', ')} WHERE id = ? RETURNING *`,
          )
          .get(...set.map(({ value }) => value), streamId),
      );
      return { stream: updated, updated: true };
    });
  }

  async transition(
    streamId: string,
    transition: StreamTransition,
  ): Promise<void> {
    this.#transition(streamId, transition);
  }

  async appendChunks(
    chunks: readonly StreamChunkData[],
    ends: readonly StreamEnd[],
  ): Promise<void> {
    this.#write(() => {
      for (const chunk of chunks) {
        this.#sql.run(
          ...statement`INSERT INTO stream_chunks (streamId, seq, data, createdAt)
           VALUES (${chunk.streamId}, ${chunk.seq}, ${JSON.stringify(chunk.data)}, ${chunk.createdAt})`,
        );
      }
      for (const { streamId, ...transition } of ends) {
        // An ended stream takes the chunks and stays ended.
        if (
          !this.#transition(streamId, transition) &&
          this.#status(streamId) === undefined
        ) {
          throw new Error(`Stream "${streamId}" not found`);
        }
      }
    });
  }

  async getChunks(
    streamId: string,
    { fromSeq, limit }: { readonly fromSeq?: number; readonly limit?: number },
  ): Promise<StoredChunk[]> {
    return z.array(chunkRow).parse(this.#chunkRows(streamId, fromSeq, limit));
  }

  async deleteStream(streamId: string): Promise<void> {
    this.#delete(streamId);
  }

  async replaceStream(
    stream: StreamData,
    check: (status: StreamStatus | undefined) => void,
  ): Promise<void> {
    this.#write(() => {
      check(this.#status(stream.id));
      this.#delete(stream.id);
      this.#insert(stream);
    });
  }

  #write<T>(work: () => T extends PromiseLike<unknown> ? never : T): T {
    return transaction(this.#db, work, { mode: 'immediate' });
  }

  #stream(streamId: string): StreamData | undefined {
    return streamRow
      .optional()
      .parse(this.#sql.get`SELECT * FROM streams WHERE id = ${streamId}`);
  }

  #status(streamId: string): StreamStatus | undefined {
    return statusRow
      .optional()
      .parse(this.#sql.get`SELECT status FROM streams WHERE id = ${streamId}`)
      ?.status;
  }

  #insert(stream: StreamData): void {
    this.#sql.run(
      ...statement`INSERT INTO streams (id, status, createdAt, startedAt, finishedAt, cancelRequestedAt, error)
       VALUES (${stream.id}, ${stream.status}, ${stream.createdAt}, ${stream.startedAt}, ${stream.finishedAt}, ${stream.cancelRequestedAt}, ${stream.error})`,
    );
  }

  #delete(streamId: string): void {
    this.#sql.run(...statement`DELETE FROM streams WHERE id = ${streamId}`);
  }

  /** Whether the stream made the transition. */
  #transition(streamId: string, { from, update }: StreamTransition): boolean {
    const set = assignments(update, COLUMNS);
    const { changes } = this.#db
      .prepare(
        `UPDATE streams SET ${set.map(({ column }) => `${column} = ?`).join(', ')}
          WHERE id = ? AND status IN (${from.map(() => '?').join(', ')})`,
      )
      .run(...set.map(({ value }) => value), streamId, ...from);
    return changes === 1;
  }

  #chunkRows(streamId: string, fromSeq?: number, limit?: number) {
    if (fromSeq !== undefined && limit !== undefined) {
      return this.#sql
        .all`SELECT * FROM stream_chunks WHERE streamId = ${streamId} AND seq >= ${fromSeq} ORDER BY seq ASC LIMIT ${limit}`;
    }
    if (fromSeq !== undefined) {
      return this.#sql
        .all`SELECT * FROM stream_chunks WHERE streamId = ${streamId} AND seq >= ${fromSeq} ORDER BY seq ASC`;
    }
    if (limit !== undefined) {
      return this.#sql
        .all`SELECT * FROM stream_chunks WHERE streamId = ${streamId} ORDER BY seq ASC LIMIT ${limit}`;
    }
    return this.#sql
      .all`SELECT * FROM stream_chunks WHERE streamId = ${streamId} ORDER BY seq ASC`;
  }
}
