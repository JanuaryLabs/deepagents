import type { PgBoss, Queue, QueueResult } from 'pg-boss';
import { v7 as uuidv7 } from 'uuid';

/**
 * Creates the queue `name` when it is missing, and returns it as pg-boss
 * stores it: `options` never change a queue that exists. Afterwards pg-boss
 * holds the queue's metadata, so a `send` on a caller's transaction needs that
 * transaction's connection alone. Without it pg-boss reads the metadata on its
 * own database before it honors the transaction's `db`, and would wait for a
 * pool connection which that transaction may be holding.
 */
export async function ensureQueue(
  boss: PgBoss,
  name: string,
  options?: Omit<Queue, 'name'>,
): Promise<QueueResult> {
  const existing = await boss.getQueue(name);
  if (existing) {
    // `getQueue` leaves the metadata cache as it is; `findJobs` fills it.
    await boss.findJobs(name, { id: uuidv7() });
    return existing;
  }
  // `createQueue` keeps a queue that exists, but Postgres asks its role for the
  // permission to insert one all the same, which a worker on queues that a
  // deploy step made may not have. It fills the cache itself.
  await boss.createQueue(name, options);
  const created = await boss.getQueue(name);
  if (!created) throw new Error(`Queue "${name}" was not initialized`);
  return created;
}
