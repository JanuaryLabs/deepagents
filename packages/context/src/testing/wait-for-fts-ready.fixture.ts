import type { SqlServerQueryable } from '@zukhruf/sql/sqlserver';
import { waitFor } from '@zukhruf/testing/async';
import assert from 'node:assert';

/**
 * Waits until the full-text index of the store's `messages_fts` (schema dbo)
 * has indexed every committed change, so a CONTAINSTABLE query sees every row:
 * no population runs on the table and no tracked change is pending, SQL
 * Server's own "all changes indexed" state. The first wait after the store
 * opens also covers the full population that CREATE FULLTEXT INDEX starts,
 * which takes over 10 s on a loaded server (#8734), so the wait ends at the
 * test's signal, not at a bound of its own.
 */
export async function waitForFtsReady(
  queryable: Pick<SqlServerQueryable, 'query'>,
  signal: AbortSignal,
): Promise<void> {
  await waitFor(
    async () => {
      const [index] = await queryable.query(
        `
          SELECT
            OBJECTPROPERTYEX(OBJECT_ID('[dbo].[messages_fts]'), 'TableFulltextPopulateStatus') AS populateStatus,
            OBJECTPROPERTYEX(OBJECT_ID('[dbo].[messages_fts]'), 'TableFulltextPendingChanges') AS pendingChanges
        `,
        {},
      );
      assert.deepStrictEqual(
        { ...index },
        { populateStatus: 0, pendingChanges: 0 },
      );
    },
    { signal, interval: 100 },
  );
}
