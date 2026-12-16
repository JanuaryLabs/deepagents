import type { SqlServerQueryable } from '@zukhruf/sql/sqlserver';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Waits until the context store's full-text catalogs stop populating, so a
 * CONTAINSTABLE query sees every row. A server without catalogs (Azure SQL
 * Edge) returns at once: the store then searches with LIKE. Throws when the
 * catalogs are still populating after maxWaitMs.
 */
export async function waitForFtsReady(
  queryable: Pick<SqlServerQueryable, 'query'>,
  maxWaitMs = 10_000,
  pollIntervalMs = 100,
): Promise<void> {
  const start = performance.now();
  while (performance.now() - start < maxWaitMs) {
    const catalogs = await queryable.query(
      `
        SELECT FULLTEXTCATALOGPROPERTY(name, 'PopulateStatus') AS status
        FROM sys.fulltext_catalogs
        WHERE name LIKE '%context_store_catalog'
      `,
      {},
    );
    if (catalogs.every((c) => c.status === 0 || c.status == null)) return;
    await sleep(pollIntervalMs);
  }
  throw new Error(
    `Full-text catalogs matching '%context_store_catalog' were still populating after ${maxWaitMs}ms`,
  );
}
