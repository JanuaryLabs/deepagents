import type {
  PostgresDatabase,
  PostgresDatabaseTransaction,
} from '@zukhruf/database/postgres';
import { quoteIdentifier } from '@zukhruf/sql/postgres';

import { declaration } from '../ddl.postgres.ts';
import type {
  AdmittedMessageDriver,
  Signal,
} from './admitted-message-driver.ts';

/** The SQL of the digests on Postgres, on the host's database or inside one open transaction of it. */
export class PostgresAdmittedMessageDriver implements AdmittedMessageDriver {
  readonly #at: PostgresDatabase | PostgresDatabaseTransaction;
  readonly #schema: string;
  readonly #table: string;

  constructor(
    at: PostgresDatabase | PostgresDatabaseTransaction,
    schema: string,
  ) {
    this.#at = at;
    this.#schema = schema;
    this.#table = `${quoteIdentifier(schema)}."zukhruf_admitted_messages"`;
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

  async digests(turnId: string, signal: Signal): Promise<unknown> {
    return this.#at.queryable.query(
      `SELECT digest FROM ${this.#table}
        WHERE turn_id = $1`,
      [turnId],
      { signal },
    );
  }

  async record(
    turnId: string,
    chatId: string,
    digest: string,
    signal: Signal,
  ): Promise<void> {
    await this.#at.queryable.query(
      `INSERT INTO ${this.#table}
         (turn_id, chat_id, digest)
       VALUES ($1, $2, $3)`,
      [turnId, chatId, digest],
      { signal },
    );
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
