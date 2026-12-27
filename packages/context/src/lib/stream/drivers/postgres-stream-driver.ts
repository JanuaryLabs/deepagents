import {
  type PostgresParameter,
  type PostgresQueryable,
  type PostgresRow,
  quoteIdentifier,
} from '@zukhruf/sql/postgres';
import { z } from 'zod';

import { bigintColumn } from '../../store/columns.ts';
import type { PostgresPlace } from '../../store/postgres-place.ts';
import { declaration } from '../ddl.stream.postgres.ts';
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

// Row shapes as pg returns them for ddl.stream.postgres.ts: BIGINT arrives as
// a string (see bigintColumn), INTEGER as a number, JSONB parsed.

const storedStream = z
  .object({
    id: z.string(),
    status: streamStatus,
    created_at: bigintColumn,
    started_at: bigintColumn.nullable(),
    finished_at: bigintColumn.nullable(),
    cancel_requested_at: bigintColumn.nullable(),
    error: z.string().nullable(),
  })
  .transform((row): StreamData => ({
    id: row.id,
    status: row.status,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    cancelRequestedAt: row.cancel_requested_at,
    error: row.error,
  }));

const statusRow = z.object({ status: streamStatus });

const idRow = z.object({ id: z.string() });

const storedChunk = z
  .object({
    stream_id: z.string(),
    seq: z.number(),
    data: z.unknown(),
    created_at: bigintColumn,
  })
  .transform((row): StoredChunk => ({
    streamId: row.stream_id,
    seq: row.seq,
    data: row.data,
    createdAt: row.created_at,
  }));

const COLUMNS: readonly (readonly [keyof StreamUpdate, string])[] = [
  ['status', 'status'],
  ['startedAt', 'started_at'],
  ['finishedAt', 'finished_at'],
  ['cancelRequestedAt', 'cancel_requested_at'],
  ['error', 'error'],
];

function streamParams(stream: StreamData): PostgresParameter[] {
  return [
    stream.id,
    stream.status,
    stream.createdAt,
    stream.startedAt,
    stream.finishedAt,
    stream.cancelRequestedAt,
    stream.error,
  ];
}

/** The `SET` list of an update, with its values from `$1` on. */
function setClause(update: StreamUpdate): {
  readonly sql: string;
  readonly params: PostgresParameter[];
} {
  const set = assignments(update, COLUMNS);
  return {
    sql: set.map(({ column }, index) => `${column} = $${index + 1}`).join(', '),
    params: set.map(({ value }) => value),
  };
}

/** The SQL of the stream store on Postgres, on the host's database or inside one open transaction of it. */
export class PostgresStreamDriver implements StreamDriver {
  readonly #at: PostgresPlace;
  readonly #schema: string;
  readonly #streams: string;
  readonly #chunks: string;

  constructor(at: PostgresPlace, schema: string) {
    const quoted = quoteIdentifier(schema);
    this.#at = at;
    this.#schema = schema;
    this.#streams = `${quoted}."streams"`;
    this.#chunks = `${quoted}."stream_chunks"`;
  }

  provision(signal: Signal): Promise<void> | undefined {
    // Whoever opened the transaction provisioned: a provision inside it waits
    // for a second connection of the pool.
    if (!('provision' in this.#at)) return undefined;
    return this.#at.provision(declaration(this.#schema), {
      rows: 'keep',
      signal,
    });
  }

  async createStream(stream: StreamData, signal: Signal): Promise<void> {
    await this.#query(this.#insertSql(), streamParams(stream), signal);
  }

  async registerStream(
    stream: StreamData,
    signal: Signal,
  ): Promise<{ stream: StreamData; created: boolean } | undefined> {
    const [inserted] = await this.#query(
      `${this.#insertSql()}
       ON CONFLICT(id) DO NOTHING
       RETURNING *`,
      streamParams(stream),
      signal,
    );
    const created = storedStream.optional().parse(inserted);
    if (created !== undefined) return { stream: created, created: true };
    const existing = await this.getStream(stream.id, signal);
    return existing === undefined
      ? undefined
      : { stream: existing, created: false };
  }

  async getStream(
    streamId: string,
    signal: Signal,
  ): Promise<StreamData | undefined> {
    const [row] = await this.#query(
      `SELECT * FROM ${this.#streams} WHERE id = $1`,
      [streamId],
      signal,
    );
    return storedStream.optional().parse(row);
  }

  async getStreamStatus(
    streamId: string,
    signal: Signal,
  ): Promise<StreamStatus | undefined> {
    const [row] = await this.#query(
      `SELECT status FROM ${this.#streams} WHERE id = $1`,
      [streamId],
      signal,
    );
    return statusRow.optional().parse(row)?.status;
  }

  async listStreamIds(
    options: ListStreamIdsOptions,
    signal: Signal,
  ): Promise<string[]> {
    const params: PostgresParameter[] = [];
    const where: string[] = [];

    if (options.status) {
      params.push(options.status);
      where.push(`status = $${params.length}`);
    }

    if (options.prefix !== undefined && options.prefix !== '') {
      params.push(options.prefix);
      where.push(`starts_with(id, $${params.length})`);
    }

    let sql = `SELECT id FROM ${this.#streams}`;
    if (where.length > 0) sql += ` WHERE ${where.join(' AND ')}`;
    sql += ' ORDER BY created_at ASC, id ASC';

    const rows = await this.#query(sql, params, signal);
    return z
      .array(idRow)
      .parse(rows)
      .map((row) => row.id);
  }

  async updateStream(
    streamId: string,
    update: StreamUpdater,
    signal: Signal,
  ): Promise<StreamUpdateResult | undefined> {
    return this.#transaction(signal, async (queryable) => {
      const [selected] = await queryable.query(
        `SELECT * FROM ${this.#streams} WHERE id = $1 FOR UPDATE`,
        [streamId],
        { signal },
      );
      const stream = storedStream.optional().parse(selected);
      if (stream === undefined) return undefined;

      const set = setClause(update(stream) ?? {});
      if (set.params.length === 0) return { stream, updated: false };

      const [updated] = await queryable.query(
        `UPDATE ${this.#streams}
            SET ${set.sql}
          WHERE id = $${set.params.length + 1}
          RETURNING *`,
        [...set.params, streamId],
        { signal },
      );
      return { stream: storedStream.parse(updated), updated: true };
    });
  }

  async transition(
    streamId: string,
    transition: StreamTransition,
    signal: Signal,
  ): Promise<void> {
    const { sql, params } = this.#transitionStatement(streamId, transition);
    await this.#query(sql, params, signal);
  }

  async appendChunks(
    chunks: readonly StreamChunkData[],
    ends: readonly StreamEnd[],
    signal: Signal,
  ): Promise<void> {
    const params = [
      JSON.stringify(
        chunks.map((chunk) => ({
          stream_id: chunk.streamId,
          seq: chunk.seq,
          data: chunk.data,
          created_at: chunk.createdAt,
        })),
      ),
    ];
    const insertSql = `INSERT INTO ${this.#chunks} (stream_id, seq, data, created_at)
       SELECT stream_id, seq, data, created_at
       FROM jsonb_to_recordset($1::jsonb)
         AS rows(stream_id TEXT, seq INTEGER, data JSONB, created_at BIGINT)`;

    if (ends.length === 0) {
      await this.#query(insertSql, params, signal);
      return;
    }

    await this.#transaction(signal, async (queryable) => {
      await queryable.query(insertSql, params, { signal });
      for (const { streamId, ...transition } of ends) {
        const { sql, params } = this.#transitionStatement(streamId, transition);
        const ended = await queryable.query(sql, params, { signal });
        if (ended.length === 1) continue;
        // An ended stream takes the chunks and stays ended.
        const existing = await queryable.query(
          `SELECT id FROM ${this.#streams} WHERE id = $1`,
          [streamId],
          { signal },
        );
        if (existing.length !== 1) {
          throw new Error(`Stream "${streamId}" not found`);
        }
      }
    });
  }

  async getChunks(
    streamId: string,
    { fromSeq, limit }: { readonly fromSeq?: number; readonly limit?: number },
    signal: Signal,
  ): Promise<StoredChunk[]> {
    const params: PostgresParameter[] = [streamId];
    let sql = `SELECT * FROM ${this.#chunks} WHERE stream_id = $1`;

    if (fromSeq !== undefined) {
      params.push(fromSeq);
      sql += ` AND seq >= $${params.length}`;
    }

    sql += ' ORDER BY seq ASC';

    if (limit !== undefined) {
      params.push(limit);
      sql += ` LIMIT $${params.length}`;
    }

    return z.array(storedChunk).parse(await this.#query(sql, params, signal));
  }

  async deleteStream(streamId: string, signal: Signal): Promise<void> {
    await this.#query(
      `DELETE FROM ${this.#streams} WHERE id = $1`,
      [streamId],
      signal,
    );
  }

  async replaceStream(
    stream: StreamData,
    check: (status: StreamStatus | undefined) => void,
    signal: Signal,
  ): Promise<void> {
    await this.#transaction(signal, async (queryable) => {
      const [selected] = await queryable.query(
        `SELECT * FROM ${this.#streams} WHERE id = $1 FOR UPDATE`,
        [stream.id],
        { signal },
      );
      check(statusRow.optional().parse(selected)?.status);
      await queryable.query(
        `DELETE FROM ${this.#streams} WHERE id = $1`,
        [stream.id],
        { signal },
      );
      await queryable.query(this.#insertSql(), streamParams(stream), {
        signal,
      });
    });
  }

  #insertSql(): string {
    return `INSERT INTO ${this.#streams}
       (id, status, created_at, started_at, finished_at, cancel_requested_at, error)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`;
  }

  /** Gives the id back when the stream made the transition. */
  #transitionStatement(
    streamId: string,
    { from, update }: StreamTransition,
  ): { readonly sql: string; readonly params: PostgresParameter[] } {
    const set = setClause(update);
    const next = set.params.length + 1;
    return {
      sql: `UPDATE ${this.#streams}
          SET ${set.sql}
          WHERE id = $${next} AND status = ANY($${next + 1}::text[])
          RETURNING id`,
      params: [...set.params, streamId, [...from]],
    };
  }

  async #transaction<T>(
    signal: Signal,
    work: (queryable: PostgresQueryable) => Promise<T>,
  ): Promise<T> {
    return this.#at.queryable.transaction(work, { signal });
  }

  async #query(
    sql: string,
    params: readonly PostgresParameter[],
    signal: Signal,
  ): Promise<readonly PostgresRow[]> {
    return this.#at.queryable.query(sql, params, { signal });
  }
}
