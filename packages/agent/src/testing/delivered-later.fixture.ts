import { untilAborted } from '@zukhruf/async';
import type { PgBoss } from 'pg-boss';

/**
 * Resolves once `boss` delivers a job, on a queue of its own, that came due
 * at `due`: a date, or a number of seconds after the call. A test waits on it to see that nothing more
 * happens: by then each worker of `boss` that polls more often has claimed
 * every job it could, also one that waited for its retry.
 */
export async function deliveredLater(
  boss: PgBoss,
  due: Date | number,
  signal: AbortSignal,
): Promise<void> {
  const queue = `later-${crypto.randomUUID()}`;
  const delivered: PromiseWithResolvers<void> = Promise.withResolvers();
  await boss.createQueue(queue);
  await boss.send(queue, {}, { startAfter: due });
  const id = await boss.work(queue, { pollingIntervalSeconds: 0.5 }, async () =>
    delivered.resolve(),
  );
  try {
    await untilAborted(delivered.promise, signal);
  } finally {
    await boss.offWork(queue, { id, wait: true });
  }
}
