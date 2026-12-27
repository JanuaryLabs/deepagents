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
import { DeletedConversationStore } from './store.ts';

const existsRowsSchema = z.tuple([z.object({ exists: z.boolean() })]);

export interface PostgresDeletedConversationStoreOptions {
  /** Borrowed: the host owns the pool and the store never ends it. */
  pool: Pool;
  /** PostgreSQL schema the table lives in. Default: `public`. */
  schema?: string;
}

/** PostgreSQL tombstones of deleted chats, which every worker on the database shares. */
export class PostgresDeletedConversationStore extends DeletedConversationStore {
  readonly #at: PostgresDatabase | PostgresDatabaseTransaction;
  readonly #table: string;

  private constructor(at: PostgresDatabase | PostgresDatabaseTransaction) {
    super();
    this.#at = at;
    this.#table = `${quoteIdentifier(at.schema)}."zukhruf_deleted_conversations"`;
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
    options: PostgresDeletedConversationStoreOptions,
  ): Promise<PostgresDeletedConversationStore> {
    const database = new PostgresDatabase(
      new NodePostgresQueryable(options.pool),
      { schema: options.schema ?? 'public' },
    );
    await declaration(database.schema).check(database.queryable);
    return new PostgresDeletedConversationStore(database);
  }

  /** A view of this store whose reads and writes run inside `tx`. */
  bind(tx: PostgresDatabaseTransaction): DeletedConversationStore {
    return new PostgresDeletedConversationStore(tx);
  }

  override async has(chatId: string): Promise<boolean> {
    const rows = await this.#at.queryable.query(
      `SELECT EXISTS (
         SELECT 1 FROM ${this.#table}
          WHERE chat_id = $1)`,
      [chatId],
    );
    return existsRowsSchema.parse(rows)[0].exists;
  }

  override async add(chatId: string, deletedAt: number): Promise<void> {
    await this.#at.queryable.query(
      `INSERT INTO ${this.#table}
         (chat_id, deleted_at)
       VALUES ($1, $2)
       ON CONFLICT (chat_id) DO NOTHING`,
      [chatId, deletedAt],
    );
  }
}
