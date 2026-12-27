import {
  PostgresDatabase,
  type PostgresDatabaseTransaction,
} from '@zukhruf/database/postgres';
import type { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { quoteIdentifier } from '@zukhruf/sql/postgres';
import type { Pool } from 'pg';
import { z } from 'zod';

import { declaration } from './ddl.postgres.ts';
import { AdmittedMessageStore } from './store.ts';

const digestRowsSchema = z.array(z.object({ digest: z.string() })).max(1);

export interface PostgresAdmittedMessageStoreOptions {
  /** Borrowed: the host owns the pool and the store never ends it. */
  pool: Pool;
  /** PostgreSQL schema the table lives in. Default: `public`. */
  schema?: string;
}

/** PostgreSQL digests of admitted messages, which every worker on the database shares. */
export class PostgresAdmittedMessageStore extends AdmittedMessageStore {
  readonly #at: PostgresDatabase | PostgresDatabaseTransaction;
  readonly #table: string;

  private constructor(at: PostgresDatabase | PostgresDatabaseTransaction) {
    super();
    this.#at = at;
    this.#table = `${quoteIdentifier(at.schema)}."zukhruf_admitted_messages"`;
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
    options: PostgresAdmittedMessageStoreOptions,
  ): Promise<PostgresAdmittedMessageStore> {
    const database = new PostgresDatabase(
      new NodePostgresQueryable(options.pool),
      { schema: options.schema ?? 'public' },
    );
    await declaration(database.schema).check(database.queryable);
    return new PostgresAdmittedMessageStore(database);
  }

  /** A view of this store whose reads and writes run inside `tx`. */
  bind(tx: PostgresDatabaseTransaction): AdmittedMessageStore {
    return new PostgresAdmittedMessageStore(tx);
  }

  override async digestOf(turnId: string): Promise<string | undefined> {
    const rows = await this.#at.queryable.query(
      `SELECT digest FROM ${this.#table}
        WHERE turn_id = $1`,
      [turnId],
    );
    return digestRowsSchema.parse(rows)[0]?.digest;
  }

  override async record(
    turnId: string,
    chatId: string,
    digest: string,
  ): Promise<void> {
    await this.#at.queryable.query(
      `INSERT INTO ${this.#table}
         (turn_id, chat_id, digest)
       VALUES ($1, $2, $3)`,
      [turnId, chatId, digest],
    );
  }

  override async forget(chatId: string): Promise<void> {
    await this.#at.queryable.query(
      `DELETE FROM ${this.#table}
        WHERE chat_id = $1`,
      [chatId],
    );
  }
}
