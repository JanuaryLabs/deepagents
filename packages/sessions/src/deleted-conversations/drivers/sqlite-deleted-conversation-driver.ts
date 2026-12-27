import type { SqliteDatabase } from '@zukhruf/database/sqlite';

import { declaration } from '../ddl.sqlite.ts';
import type {
  DeletedConversationDriver,
  Signal,
} from './deleted-conversation-driver.ts';

/** The SQL of the tombstones on SQLite. No method awaits, so its SQL has run when its call returns. */
export class SqliteDeletedConversationDriver implements DeletedConversationDriver {
  readonly #database: SqliteDatabase;

  constructor(database: SqliteDatabase) {
    this.#database = database;
  }

  provision(signal: Signal): undefined {
    this.#database.provision(declaration, { rows: 'keep', signal });
  }

  async has(chatId: string): Promise<boolean> {
    return (
      this.#database.connection
        .prepare(
          'SELECT 1 FROM zukhruf_deleted_conversations WHERE chat_id = ?',
        )
        .get(chatId) !== undefined
    );
  }

  async add(chatId: string, deletedAt: number): Promise<void> {
    this.#database.connection
      .prepare(
        `INSERT INTO zukhruf_deleted_conversations (chat_id, deleted_at)
         VALUES (?, ?) ON CONFLICT (chat_id) DO NOTHING`,
      )
      .run(chatId, deletedAt);
  }
}
