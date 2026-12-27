import type {
  PostgresDatabase,
  PostgresDatabaseTransaction,
} from '@zukhruf/database/postgres';
import { quoteIdentifier } from '@zukhruf/sql/postgres';
import { z } from 'zod';

import { declaration } from '../ddl.postgres.ts';
import type { SandboxUse } from '../sandbox-use.ts';
import type { SandboxUseDriver, Signal } from './sandbox-use-driver.ts';

/** `pg` reads a BIGINT as text. */
const usedAt = z.coerce.number().int();

const useRows = z
  .array(z.object({ turnId: z.string().nullable(), usedAt }))
  .max(1);

const usedAtRows = z.tuple([z.object({ usedAt })]);

/**
 * The SQL of the last uses on Postgres, by the clock of its server, on the
 * host's database or inside one open transaction of it.
 */
export class PostgresSandboxUseDriver implements SandboxUseDriver {
  readonly #at: PostgresDatabase | PostgresDatabaseTransaction;
  readonly #schema: string;
  readonly #table: string;

  constructor(
    at: PostgresDatabase | PostgresDatabaseTransaction,
    schema: string,
  ) {
    this.#at = at;
    this.#schema = schema;
    this.#table = `${quoteIdentifier(schema)}."zukhruf_sandbox_uses"`;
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

  async lastUse(
    chatId: string,
    signal: Signal,
  ): Promise<SandboxUse | undefined> {
    const rows = await this.#at.queryable.query(
      `SELECT turn_id AS "turnId", used_at AS "usedAt"
         FROM ${this.#table}
        WHERE chat_id = $1`,
      [chatId],
      { signal },
    );
    return useRows.parse(rows)[0];
  }

  async record(
    chatId: string,
    turnId: string | null,
    signal: Signal,
  ): Promise<number> {
    // clock_timestamp(), not now(): now() is when the transaction began,
    // before it waited for the tree's lock.
    const rows = await this.#at.queryable.query(
      `INSERT INTO ${this.#table} AS last
         (chat_id, turn_id, used_at)
       VALUES ($1, $2, floor(extract(epoch FROM clock_timestamp()) * 1000))
       ON CONFLICT (chat_id) DO UPDATE SET
         turn_id = excluded.turn_id,
         used_at = greatest(last.used_at, excluded.used_at)
       RETURNING used_at AS "usedAt"`,
      [chatId, turnId],
      { signal },
    );
    return usedAtRows.parse(rows)[0].usedAt;
  }

  async forget(chatId: string, signal: Signal): Promise<void> {
    await this.#at.queryable.query(
      `DELETE FROM ${this.#table}
        WHERE chat_id = $1`,
      [chatId],
      { signal },
    );
  }
}
