import type { SqliteDatabase } from '@zukhruf/database/sqlite';
import { z } from 'zod';

import { declaration } from '../ddl.sqlite.ts';
import type { SandboxUse } from '../sandbox-use.ts';
import type { SandboxUseDriver, Signal } from './sandbox-use-driver.ts';

const useRow = z
  .object({ turnId: z.string().nullable(), usedAt: z.number() })
  .optional();

const usedAtRow = z.object({ usedAt: z.number() });

/**
 * The SQL of the last uses on SQLite, by the clock of its process. No method
 * awaits, so its SQL has run when its call returns.
 */
export class SqliteSandboxUseDriver implements SandboxUseDriver {
  readonly #database: SqliteDatabase;

  constructor(database: SqliteDatabase) {
    this.#database = database;
  }

  provision(signal: Signal): undefined {
    this.#database.provision(declaration, { rows: 'keep', signal });
  }

  async lastUse(chatId: string): Promise<SandboxUse | undefined> {
    return useRow.parse(
      this.#database.connection
        .prepare(
          `SELECT turn_id AS turnId, used_at AS usedAt
             FROM zukhruf_sandbox_uses WHERE chat_id = ?`,
        )
        .get(chatId),
    );
  }

  async record(chatId: string, turnId: string | null): Promise<number> {
    return usedAtRow.parse(
      this.#database.connection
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

  async forget(chatId: string): Promise<void> {
    this.#database.connection
      .prepare('DELETE FROM zukhruf_sandbox_uses WHERE chat_id = ?')
      .run(chatId);
  }
}
