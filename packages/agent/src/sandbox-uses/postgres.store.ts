import type { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import type { Pool } from 'pg';
import { z } from 'zod';

import {
  PostgresStoreDatabase,
  type PostgresTransaction,
} from '@deepagents/context';

import { declaration } from './ddl.postgres.ts';
import { type SandboxUse, SandboxUseStore } from './store.ts';

/** `pg` reads a BIGINT as text. */
const usedAtSchema = z.coerce.number().int();

const useRowsSchema = z
  .array(z.object({ turnId: z.string().nullable(), usedAt: usedAtSchema }))
  .max(1);

const usedAtRowsSchema = z.tuple([z.object({ usedAt: usedAtSchema })]);

export interface PostgresSandboxUseStoreOptions {
  /** Borrowed: the host owns the pool and the store never ends it. */
  pool: Pool;
  /** PostgreSQL schema the table lives in. Default: `public`. */
  schema?: string;
}

/** PostgreSQL last uses of sandboxes, which every worker on the database shares, by the clock of its server. */
export class PostgresSandboxUseStore extends SandboxUseStore {
  readonly #database: PostgresStoreDatabase;

  private constructor(database: PostgresStoreDatabase) {
    super();
    this.#database = database;
  }

  /** The table of the store in `schema`; the host applies it with `rows: 'keep'` before the store opens. */
  static declaration(schema = 'public'): PostgresDeclaration {
    return declaration(schema);
  }

  /**
   * Opens the store. Throws `SchemaDriftError` when the schema does not store
   * the declaration; runs no DDL.
   */
  static async open(
    options: PostgresSandboxUseStoreOptions,
  ): Promise<PostgresSandboxUseStore> {
    const database = new PostgresStoreDatabase(options.pool, options.schema);
    await declaration(database.schema).check(
      new NodePostgresQueryable(options.pool),
    );
    return new PostgresSandboxUseStore(database);
  }

  /** A view of this store whose reads and writes run inside `tx`. */
  bind(tx: PostgresTransaction): SandboxUseStore {
    return new PostgresSandboxUseStore(this.#database.bind(tx));
  }

  override async lastUse(chatId: string): Promise<SandboxUse | undefined> {
    const result = await this.#database.query(
      `SELECT turn_id AS "turnId", used_at AS "usedAt"
         FROM ${this.#database.table('zukhruf_sandbox_uses')}
        WHERE chat_id = $1`,
      [chatId],
    );
    return useRowsSchema.parse(result.rows)[0];
  }

  override async record(
    chatId: string,
    turnId: string | null,
  ): Promise<number> {
    // clock_timestamp(), not now(): now() is when the transaction began,
    // before it waited for the tree's lock.
    const result = await this.#database.query(
      `INSERT INTO ${this.#database.table('zukhruf_sandbox_uses')} AS last
         (chat_id, turn_id, used_at)
       VALUES ($1, $2, floor(extract(epoch FROM clock_timestamp()) * 1000))
       ON CONFLICT (chat_id) DO UPDATE SET
         turn_id = excluded.turn_id,
         used_at = greatest(last.used_at, excluded.used_at)
       RETURNING used_at AS "usedAt"`,
      [chatId, turnId],
    );
    return usedAtRowsSchema.parse(result.rows)[0].usedAt;
  }

  override async forget(chatId: string): Promise<void> {
    await this.#database.query(
      `DELETE FROM ${this.#database.table('zukhruf_sandbox_uses')}
        WHERE chat_id = $1`,
      [chatId],
    );
  }
}
