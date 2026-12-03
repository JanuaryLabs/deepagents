import type { DatabaseSync } from 'node:sqlite';

import { declaration } from './ddl.sqlite.ts';
import { DeletedConversationStore } from './store.ts';

/** SQLite tombstones of deleted chats, on the connection it is given. */
export class SqliteDeletedConversationStore extends DeletedConversationStore {
  /** The table of the store; the host applies it with `rows: 'keep'` before the store opens. */
  static readonly declaration = declaration;

  readonly #database: DatabaseSync;

  /** Throws `SchemaDriftError` when the database does not store the declaration; runs no DDL. */
  constructor(database: DatabaseSync) {
    super();
    declaration.check(database);
    this.#database = database;
  }

  override async has(chatId: string): Promise<boolean> {
    return (
      this.#database
        .prepare(
          'SELECT 1 FROM zukhruf_deleted_conversations WHERE chat_id = ?',
        )
        .get(chatId) !== undefined
    );
  }

  override async add(chatId: string, deletedAt: number): Promise<void> {
    this.#database
      .prepare(
        `INSERT INTO zukhruf_deleted_conversations (chat_id, deleted_at)
         VALUES (?, ?) ON CONFLICT (chat_id) DO NOTHING`,
      )
      .run(chatId, deletedAt);
  }
}
