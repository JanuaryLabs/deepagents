import { NodePostgresQueryable } from '@zukhruf/sql/postgres';
import type pg from 'pg';
import { z } from 'zod';

import { PostgresStoreDatabase } from '@deepagents/context';

import { regenerateMarksDeclaration } from './declaration.ts';

export interface RegenerateMarksOptions {
  /** A host pool on the database the declaration was applied to. Never ended here. */
  readonly pool: pg.Pool;
  /** Default: `public`. */
  readonly schema?: string;
}

/** The turn a regenerate supersedes: eve's id, as `turn.started` names it. */
export interface SupersededTurn {
  readonly turnId: string;
}

const markRow = z.object({ turn_id: z.string() });

/**
 * One row per session naming the turn its last regenerate superseded. A
 * later mark replaces it; nothing deletes it, since the strategy drops the
 * turn's exchange only while it is still in the history (ADR 0007).
 */
export class RegenerateMarks {
  readonly #database: PostgresStoreDatabase;

  constructor(database: PostgresStoreDatabase) {
    this.#database = database;
  }

  async mark(sessionId: string, superseded: SupersededTurn): Promise<void> {
    await this.#database.query(
      `INSERT INTO ${this.#database.table('eve_regenerate_marks')} (session_id, turn_id)
         VALUES ($1, $2)
         ON CONFLICT (session_id) DO UPDATE SET turn_id = EXCLUDED.turn_id`,
      [sessionId, superseded.turnId],
    );
  }

  async superseded(sessionId: string): Promise<SupersededTurn | undefined> {
    const [row] = await this.#database.rows(
      markRow,
      `SELECT turn_id FROM ${this.#database.table('eve_regenerate_marks')}
        WHERE session_id = $1`,
      [sessionId],
    );
    return row === undefined ? undefined : { turnId: row.turn_id };
  }
}

/** Opens the marks. Throws `SchemaDriftError` when the schema does not hold their table; runs no DDL. */
export async function openRegenerateMarks(
  options: RegenerateMarksOptions,
): Promise<RegenerateMarks> {
  const database = new PostgresStoreDatabase(options.pool, options.schema);
  await regenerateMarksDeclaration(database.schema).check(
    new NodePostgresQueryable(options.pool),
  );
  return new RegenerateMarks(database);
}
