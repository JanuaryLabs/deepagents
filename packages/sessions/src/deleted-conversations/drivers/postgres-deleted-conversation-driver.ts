import type {
  PostgresDatabase,
  PostgresDatabaseTransaction,
} from '@zukhruf/database/postgres';
import { quoteIdentifier } from '@zukhruf/sql/postgres';
import { z } from 'zod';

import { declaration } from '../ddl.postgres.ts';
import type {
  DeletedConversationDriver,
  Signal,
} from './deleted-conversation-driver.ts';

const existsRows = z.tuple([z.object({ exists: z.boolean() })]);

/** The SQL of the tombstones on Postgres, on the host's database or inside one open transaction of it. */
export class PostgresDeletedConversationDriver implements DeletedConversationDriver {
  readonly #at: PostgresDatabase | PostgresDatabaseTransaction;
  readonly #schema: string;
  readonly #table: string;

  constructor(
    at: PostgresDatabase | PostgresDatabaseTransaction,
    schema: string,
  ) {
    this.#at = at;
    this.#schema = schema;
    this.#table = `${quoteIdentifier(schema)}."zukhruf_deleted_conversations"`;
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

  async has(chatId: string, signal: Signal): Promise<boolean> {
    const rows = await this.#at.queryable.query(
      `SELECT EXISTS (
         SELECT 1 FROM ${this.#table}
          WHERE chat_id = $1)`,
      [chatId],
      { signal },
    );
    return existsRows.parse(rows)[0].exists;
  }

  async add(chatId: string, deletedAt: number, signal: Signal): Promise<void> {
    await this.#at.queryable.query(
      `INSERT INTO ${this.#table}
         (chat_id, deleted_at)
       VALUES ($1, $2)
       ON CONFLICT (chat_id) DO NOTHING`,
      [chatId, deletedAt],
      { signal },
    );
  }
}
