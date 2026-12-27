import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { quoteIdentifier } from '@zukhruf/sql/postgres';
import pMemoize from 'p-memoize';
import type pg from 'pg';
import { z } from 'zod';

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

const markRows = z.array(z.object({ turn_id: z.string() }));

/**
 * One row per session naming the turn its last regenerate superseded. A
 * later mark replaces it; nothing deletes it, since the strategy drops the
 * turn's exchange only while it is still in the history (ADR 0007). The
 * schema is checked before the first query, not when the marks are made, so
 * an agent module builds them without a database.
 */
export class RegenerateMarks {
  readonly #database: PostgresDatabase;
  readonly #table: string;
  /** Throws `SchemaDriftError` when the schema does not hold the marks' table; runs no DDL. Runs once; a rejection is not kept, so a failed check runs again. */
  readonly #check: () => Promise<void>;

  constructor(options: RegenerateMarksOptions) {
    const database = new PostgresDatabase(
      new NodePostgresQueryable(options.pool),
      { schema: options.schema ?? 'public' },
    );
    this.#database = database;
    this.#table = `${quoteIdentifier(database.schema)}."eve_regenerate_marks"`;
    this.#check = pMemoize(() =>
      regenerateMarksDeclaration(database.schema).check(database.queryable),
    );
  }

  async mark(sessionId: string, superseded: SupersededTurn): Promise<void> {
    await this.#check();
    await this.#database.queryable.query(
      `INSERT INTO ${this.#table} (session_id, turn_id)
         VALUES ($1, $2)
         ON CONFLICT (session_id) DO UPDATE SET turn_id = EXCLUDED.turn_id`,
      [sessionId, superseded.turnId],
    );
  }

  async superseded(sessionId: string): Promise<SupersededTurn | undefined> {
    await this.#check();
    const row = markRows
      .parse(
        await this.#database.queryable.query(
          `SELECT turn_id FROM ${this.#table}
        WHERE session_id = $1`,
          [sessionId],
        ),
      )
      .at(0);
    return row === undefined ? undefined : { turnId: row.turn_id };
  }
}

/** The marks over `options.pool`; nothing reaches the database until the first call. */
export function regenerateMarks(
  options: RegenerateMarksOptions,
): RegenerateMarks {
  return new RegenerateMarks(options);
}
