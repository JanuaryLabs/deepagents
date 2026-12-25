import { waitFor } from '@zukhruf/testing/async';
import assert from 'node:assert/strict';
import type pg from 'pg';

import type { ServedEve } from '@deepagents/eve-testing';

/**
 * How the eve tests stop a process between two of its commits: a lock the
 * test holds keeps the second commit waiting. Extracted at the third test
 * file that needs them (#8989).
 */

/**
 * Holds off every write to `table` with a SHARE lock, which lets reads and
 * row locks through. Disposal lets the writes go on.
 */
export async function heldWrites(
  pool: pg.Pool,
  table: 'eve_mirror_messages' | 'eve_mirror_sessions' | 'schedule_runs',
) {
  const holder = await pool.connect();
  await holder.query('BEGIN');
  await holder.query(`LOCK TABLE ${table} IN SHARE MODE`);
  return {
    async [Symbol.asyncDispose]() {
      await holder.query('ROLLBACK');
      holder.release();
    },
  };
}

/** How many of the app's connections named `applications` wait for a lock another transaction holds. */
export async function lockWaiters(
  pool: pg.Pool,
  applications: string,
): Promise<number> {
  const { rows } = await pool.query<{ waiting: number }>(
    `SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND application_name LIKE $1
        AND wait_event_type = 'Lock'`,
    [applications],
  );
  return rows.at(0)?.waiting ?? 0;
}

/**
 * Kills the eve process with its group and ends its connections: Postgres
 * still runs a dead client's waiting statement, which would commit once the
 * lock goes.
 */
export async function killedWithConnections(
  eve: ServedEve,
  pool: pg.Pool,
  signal: AbortSignal,
): Promise<void> {
  eve.signal('SIGKILL', { to: 'group' });
  await eve.ended;
  await waitFor(
    async () => {
      const { rows } = await pool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = current_database() AND application_name LIKE 'eve-%'`,
      );
      assert.equal(rows.length, 0);
    },
    { signal },
  );
}
