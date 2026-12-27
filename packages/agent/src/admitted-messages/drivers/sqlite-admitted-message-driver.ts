import type { SqliteDatabase } from '@zukhruf/database/sqlite';

import { declaration } from '../ddl.sqlite.ts';
import type {
  AdmittedMessageDriver,
  Signal,
} from './admitted-message-driver.ts';

/** The SQL of the digests on SQLite. No method awaits, so its SQL has run when its call returns. */
export class SqliteAdmittedMessageDriver implements AdmittedMessageDriver {
  readonly #database: SqliteDatabase;

  constructor(database: SqliteDatabase) {
    this.#database = database;
  }

  provision(signal: Signal): undefined {
    this.#database.provision(declaration, { rows: 'keep', signal });
  }

  async digests(turnId: string): Promise<unknown> {
    return this.#database.connection
      .prepare('SELECT digest FROM zukhruf_admitted_messages WHERE turn_id = ?')
      .all(turnId);
  }

  async record(turnId: string, chatId: string, digest: string): Promise<void> {
    this.#database.connection
      .prepare(
        `INSERT INTO zukhruf_admitted_messages (turn_id, chat_id, digest)
         VALUES (?, ?, ?)`,
      )
      .run(turnId, chatId, digest);
  }

  async forget(chatId: string): Promise<void> {
    this.#database.connection
      .prepare('DELETE FROM zukhruf_admitted_messages WHERE chat_id = ?')
      .run(chatId);
  }
}
