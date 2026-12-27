import type { PgBoss } from 'pg-boss';

import { PgBossWakeScheduler } from './pg-boss.wake-scheduler.ts';
import type { SettleIntent, SettleQueue } from './settle-intent.ts';

/** The queue of one follow-up's settle intents, beside the turn queue it follows. */
export function settleQueueName(turnQueue: string, followUp: string): string {
  return `${turnQueue}-settle-${followUp}`;
}

/**
 * SettleQueue on pg-boss, with the wake queues' retries: 20, with backoff up
 * to 60 s; a job that uses them all stays `failed`. `initialize` it before
 * `consume`, and before an admission records an intent for it.
 */
export class PgBossSettleQueue implements SettleQueue {
  readonly #wakes: PgBossWakeScheduler<SettleIntent>;

  /** Reaches no database. */
  constructor(boss: PgBoss, queue: string) {
    this.#wakes = new PgBossWakeScheduler<SettleIntent>(boss, {
      queue,
      pollingIntervalSeconds: 0.5,
    });
  }

  /** Creates the queue when it is missing, and fills pg-boss's cache of it, which an admission's send needs. */
  async initialize(): Promise<void> {
    await this.#wakes.initialize();
  }

  consume(
    handler: (intent: SettleIntent) => Promise<void>,
  ): Promise<AsyncDisposable> {
    return this.#wakes.consume(({ data }) => handler(data));
  }
}
