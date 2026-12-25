import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

import { declaration } from './ddl.sqlite.ts';
import { type SandboxUse, SandboxUseStore } from './store.ts';

const useRowSchema = z
  .object({ turnId: z.string().nullable(), usedAt: z.number() })
  .optional();

const usedAtRowSchema = z.object({ usedAt: z.number() });

/** SQLite last uses of sandboxes, on the connection it is given, by the clock of its process. */
export class SqliteSandboxUseStore extends SandboxUseStore {
  /** The table of the store; the host applies it with `rows: 'keep'` before the store opens. */
  static readonly declaration = declaration;

  readonly #database: DatabaseSync;

  /** Throws `SchemaDriftError` when the database does not store the declaration; runs no DDL. */
  constructor(database: DatabaseSync) {
    super();
    declaration.check(database);
    this.#database = database;
  }

  override async lastUse(chatId: string): Promise<SandboxUse | undefined> {
    return useRowSchema.parse(
      this.#database
        .prepare(
          `SELECT turn_id AS turnId, used_at AS usedAt
             FROM zukhruf_sandbox_uses WHERE chat_id = ?`,
        )
        .get(chatId),
    );
  }

  override async record(
    chatId: string,
    turnId: string | null,
  ): Promise<number> {
    return usedAtRowSchema.parse(
      this.#database
        .prepare(
          `INSERT INTO zukhruf_sandbox_uses (chat_id, turn_id, used_at)
           VALUES (?, ?, ?)
           ON CONFLICT (chat_id) DO UPDATE SET
             turn_id = excluded.turn_id,
             used_at = max(used_at, excluded.used_at)
           RETURNING used_at AS usedAt`,
        )
        .get(chatId, turnId, Date.now()),
    ).usedAt;
  }

  override async forget(chatId: string): Promise<void> {
    this.#database
      .prepare('DELETE FROM zukhruf_sandbox_uses WHERE chat_id = ?')
      .run(chatId);
  }
}
