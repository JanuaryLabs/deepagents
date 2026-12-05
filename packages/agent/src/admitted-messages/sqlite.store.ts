import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

import { declaration } from './ddl.sqlite.ts';
import { AdmittedMessageStore } from './store.ts';

const digestRowSchema = z.object({ digest: z.string() }).optional();

/** SQLite digests of admitted messages, on the connection it is given. */
export class SqliteAdmittedMessageStore extends AdmittedMessageStore {
  /** The table of the store; the host applies it with `rows: 'keep'` before the store opens. */
  static readonly declaration = declaration;

  readonly #database: DatabaseSync;

  /** Throws `SchemaDriftError` when the database does not store the declaration; runs no DDL. */
  constructor(database: DatabaseSync) {
    super();
    declaration.check(database);
    this.#database = database;
  }

  override async digestOf(turnId: string): Promise<string | undefined> {
    return digestRowSchema.parse(
      this.#database
        .prepare(
          'SELECT digest FROM zukhruf_admitted_messages WHERE turn_id = ?',
        )
        .get(turnId),
    )?.digest;
  }

  override async record(
    turnId: string,
    chatId: string,
    digest: string,
  ): Promise<void> {
    this.#database
      .prepare(
        `INSERT INTO zukhruf_admitted_messages (turn_id, chat_id, digest)
         VALUES (?, ?, ?)`,
      )
      .run(turnId, chatId, digest);
  }

  override async forget(chatId: string): Promise<void> {
    this.#database
      .prepare('DELETE FROM zukhruf_admitted_messages WHERE chat_id = ?')
      .run(chatId);
  }
}
