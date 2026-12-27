import { Lock } from '@zukhruf/async';

import type { Outbox } from './outboxes.ts';
import type { SqliteAdmissionGate } from './sqlite-admission-gate.ts';

/**
 * Sends the rows of each outbox to pg-boss, one outbox after the other and
 * each oldest row first, one at a time, each as the job id the outbox gave
 * it, and deletes a row only after its send. A process that dies between the
 * two leaves the row, and the next drain sends it again as the same job.
 */
export class OutboxRelay {
  readonly #gate: SqliteAdmissionGate;
  readonly #outboxes: readonly Outbox[];
  /** Held by a drain, and by work that must not run while a row is between its send and its delete. */
  readonly #rows = new Lock();

  constructor(gate: SqliteAdmissionGate, outboxes: readonly Outbox[]) {
    this.#gate = gate;
    this.#outboxes = outboxes;
  }

  /** Resolves once every row added before the call has reached pg-boss. */
  drain(): Promise<void> {
    return this.between(async () => {
      for (const outbox of this.#outboxes) {
        for (;;) {
          const job = await this.#gate.call(async () => outbox.oldest());
          if (!job) break;
          await job.send();
          await this.#gate.call(async () => outbox.remove(job.jobId));
        }
      }
    });
  }

  /** Runs `operation` while no drain runs. */
  between<T>(operation: () => Promise<T>): Promise<T> {
    return this.#rows.run(operation, { signal: undefined });
  }
}
