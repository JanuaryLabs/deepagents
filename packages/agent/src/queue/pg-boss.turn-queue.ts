import pMemoize from 'p-memoize';
import type { Db, JobWithMetadata, PgBoss } from 'pg-boss';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';

import { isRecord } from '@deepagents/context';

import {
  type ConsumeContext,
  type ConsumeOptions,
  type TransactionalTurnQueue,
  type TurnActivity,
  TurnQueue,
  type TurnRef,
} from './turn-queue.ts';

export interface PgBossTurnQueueOptions {
  queue?: string;
  /** Required for custom DB adapters; must match the PgBoss schema. */
  schema?: string;
  /**
   * Hard cap on one turn attempt; the job fails past this. Applies when this
   * worker creates the queue; an existing queue keeps the value it was created with.
   */
  expireInSeconds?: number;
  /** Dead-worker detection window; must be >= 10 (pg-boss constraint). */
  heartbeatSeconds?: number;
  pollingIntervalSeconds?: number;
}

/** A `<schema>.queue` catalog row, selected as `table_name AS "table"`. */
const queueCatalogRowSchema = z.object({ table: z.string() });

const withdrawnRecoverySchema = z.object({ chatId: z.string() });

/** `bind` was called before the queue was open, so pg-boss may still have to read the queue's metadata on a connection of its own. */
export class TurnQueueNotInitializedError extends Error {
  override readonly name = 'TurnQueueNotInitializedError';
  readonly queue: string;

  constructor(queue: string) {
    super(
      `PgBossTurnQueue: bind was called before initialize resolved for the queue ${JSON.stringify(queue)}; await queue.initialize() before the transaction starts`,
    );
    this.queue = queue;
  }
}

/** A settled turn's onSettled callback failed; the turn's job is released all the same. */
class TurnSettleWarning extends Error {
  readonly code = 'DEEPAGENTS_ZUKHRUF_TURN_SETTLE_FAILED';
  readonly detail: string;

  constructor(failure: unknown, turn: TurnRef) {
    super(
      `Settling a turn failed, and its job is released all the same: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.name = 'TurnSettleWarning';
    this.detail = `turn: ${turn.streamId}, chat: ${turn.chatId}`;
  }
}

/** Options after defaults and checks, as the queue opens with them. */
interface PgBossTurnQueueSettings {
  readonly queue: string;
  /** Where pg-boss puts a turn whose worker crashed. */
  readonly deadLetterQueue: string;
  readonly schema: string;
  readonly expireInSeconds: number;
  readonly heartbeatSeconds: number;
  readonly pollingIntervalSeconds: number;
}

/** A table of the PgBoss schema. */
class PgBossTable {
  /** The table's quoted name in SQL. */
  readonly sql: string;

  constructor(schema: string, name: string) {
    this.sql = [schema, name]
      .map((part) => `"${part.replaceAll('"', '""')}"`)
      .join('.');
  }
}

/** The turn queue as pg-boss stores it, which may predate this worker's options. */
interface OpenedQueue {
  readonly jobs: PgBossTable;
  readonly deadJobs: PgBossTable;
  readonly expireInSeconds: number;
}

/** A phase of the queue. Every other verb waits for the start; `bind` cannot, so each phase answers it. */
interface TurnQueuePhase {
  bind(view: TransactionalTurnQueue): TransactionalTurnQueue;
}

/** Before the queue is open, also after a start that failed. */
class NotInitialized implements TurnQueuePhase {
  readonly #queue: string;

  constructor(queue: string) {
    this.#queue = queue;
  }

  bind(): never {
    throw new TurnQueueNotInitializedError(this.#queue);
  }
}

/** Once the queue is open: pg-boss holds the queue's metadata, so a bound statement needs the caller's connection alone. */
class Initialized implements TurnQueuePhase {
  bind(view: TransactionalTurnQueue): TransactionalTurnQueue {
    return view;
  }
}

function queueSettings(
  boss: PgBoss,
  options: PgBossTurnQueueOptions,
): PgBossTurnQueueSettings {
  // pg-boss's own pooled database exposes its config; custom adapters may not.
  const db = boss.getDb();
  const configuredSchema =
    'config' in db && isRecord(db.config) ? db.config.schema : undefined;
  const bossSchema =
    typeof configuredSchema === 'string' ? configuredSchema : undefined;
  if (options.schema === undefined && bossSchema === undefined) {
    throw new Error(
      'PgBossTurnQueue cannot read the schema from a custom PgBoss database adapter; pass the PgBoss schema in options.schema',
    );
  }
  if (
    options.schema !== undefined &&
    bossSchema !== undefined &&
    options.schema !== bossSchema
  ) {
    throw new Error(
      `PgBossTurnQueue schema "${options.schema}" does not match the PgBoss schema "${bossSchema}"`,
    );
  }
  const queue = options.queue ?? 'zukhruf-turns';
  return {
    queue,
    deadLetterQueue: `${queue}-dead`,
    schema: options.schema ?? bossSchema ?? 'pgboss',
    expireInSeconds: options.expireInSeconds ?? 3600,
    heartbeatSeconds: options.heartbeatSeconds ?? 30,
    pollingIntervalSeconds: options.pollingIntervalSeconds ?? 1,
  };
}

function orphanError(output: object | null | undefined): string {
  if (output && 'message' in output && typeof output.message === 'string') {
    return output.message;
  }
  return output ? JSON.stringify(output) : 'turn orphaned';
}

function byInterruptOrder(
  left: JobWithMetadata<TurnRef>,
  right: JobWithMetadata<TurnRef>,
): number {
  if (left.state === 'active' && right.state !== 'active') return -1;
  if (left.state !== 'active' && right.state === 'active') return 1;
  if (left.priority !== right.priority) return right.priority - left.priority;
  const created = left.createdOn.getTime() - right.createdOn.getTime();
  return created || left.id.localeCompare(right.id);
}

/**
 * TurnQueue on pg-boss.
 *
 * - `key_strict_fifo` policy with `singletonKey = chatId` expresses the
 *   per-chat serialization contract: one active turn per chat and strict push
 *   order. An active/retrying/failed key blocks only its own successors, so
 *   ready turns from other chats remain fetchable.
 * - `retryLimit: 0` — a crashed turn is never silently re-run (its bash
 *   already executed). It dead-letters instead.
 * - A failed job blocks its chat's key until acknowledged; the dead-letter
 *   consumer is that acknowledgement: it reports the orphan via
 *   `onOrphaned`, then deletes the source job, unblocking the chat, then
 *   completes its own job and settles the turn.
 * - `deleteAfterSeconds: 0` — pg-boss never deletes a terminal job on a
 *   wall-clock timer. That is what makes a parked (cancelled) turn durable: it
 *   awaits its approval for as long as it takes, with no retention deadline.
 *   Cleanup is commit-driven instead — `consume` deletes a job the moment its
 *   turn runs and commits to the chain — so completed jobs don't accumulate.
 *   (`retentionSeconds`, which governs still-`created` jobs, can't be 0; a
 *   turn whose job it deletes is reported by `isLost`.)
 * - Interrupting an active turn aborts the adapter-local handler but leaves its
 *   pg-boss row `active` until that handler exits. Cancelling the row itself
 *   would surrender the strict-FIFO key early and let the successor overlap.
 *   Cross-process handler abort comes from the runtime's durable stream
 *   cancellation; this queue remains the scheduler-ordering authority.
 *
 * The `PgBoss` instance is borrowed: the caller `start()`s and `stop()`s it.
 * The constructor reaches no database. `initialize` opens the queue, and every
 * verb but `bind` waits for it, so its first call opens a queue that nobody
 * initialized.
 */
export class PgBossTurnQueue extends TurnQueue {
  readonly #boss: PgBoss;
  readonly #settings: PgBossTurnQueueSettings;
  #phase: TurnQueuePhase;
  /** Concurrent callers share one start; a failed one runs again at the next call. */
  readonly #open = pMemoize(async () => {
    const opened = await this.#openQueue();
    this.#phase = new Initialized();
    return opened;
  });
  readonly #active = new Map<string, Set<AbortController>>();
  /** Cancels that arrived before a local worker runs the turn; each expires on its own timer. */
  readonly #cancelIntents = new Map<
    string,
    { expiresAt: number; timer: ReturnType<typeof globalThis.setTimeout> }
  >();

  /**
   * Checks the schema option against the PgBoss; reaches no database. pg-boss
   * checks the other options when it takes them.
   */
  constructor(boss: PgBoss, options: PgBossTurnQueueOptions = {}) {
    super();
    this.#boss = boss;
    this.#settings = queueSettings(boss, options);
    this.#phase = new NotInitialized(this.#settings.queue);
  }

  /**
   * Opens the queue: creates the turn queue and its dead-letter queue when
   * they are missing, and checks that the schema is the PgBoss schema. A call
   * beside a running one shares it, one after a success does nothing, and one
   * after a failure tries again.
   */
  async initialize(): Promise<void> {
    await this.#open();
  }

  /** Creates the queues when they are missing; returns the turn queue as stored. */
  async #openQueue(): Promise<OpenedQueue> {
    const boss = this.#boss;
    const settings = this.#settings;
    const { deadLetterQueue } = settings;
    // `createQueue` keeps a queue that exists, but it needs the permission to
    // insert one, which a worker on queues that a deploy step made may not have.
    let deadLetter = await boss.getQueue(deadLetterQueue);
    if (!deadLetter) {
      await boss.createQueue(deadLetterQueue);
      deadLetter = await boss.getQueue(deadLetterQueue);
    }
    if (!deadLetter) {
      throw new Error(`Queue "${deadLetterQueue}" was not initialized`);
    }
    let queue = await boss.getQueue(settings.queue);
    if (!queue) {
      await boss.createQueue(settings.queue, {
        policy: 'key_strict_fifo',
        retryLimit: 0,
        expireInSeconds: settings.expireInSeconds,
        heartbeatSeconds: settings.heartbeatSeconds,
        deleteAfterSeconds: 0,
        deadLetter: deadLetterQueue,
      });
      queue = await boss.getQueue(settings.queue);
    }
    if (queue?.expireInSeconds === undefined || queue.expireInSeconds === 0) {
      throw new Error(`Queue "${settings.queue}" was not initialized`);
    }
    const { table, expireInSeconds } = queue;
    try {
      const catalog = await boss.getDb().executeSql(
        `SELECT table_name AS "table"
         FROM ${new PgBossTable(settings.schema, 'queue').sql}
         WHERE name = $1`,
        [settings.queue],
      );
      const catalogRow = queueCatalogRowSchema.safeParse(catalog.rows[0]);
      if (
        catalog.rows.length !== 1 ||
        !catalogRow.success ||
        catalogRow.data.table !== table
      ) {
        throw new Error('queue catalog does not match');
      }
      await boss
        .getDb()
        .executeSql(
          `SELECT 1 FROM ${new PgBossTable(settings.schema, table).sql} WHERE false`,
        );
    } catch (cause) {
      throw new Error(
        `PgBossTurnQueue schema "${settings.schema}" does not match the PgBoss queue; pass the PgBoss schema in options.schema`,
        { cause },
      );
    }
    // pg-boss looks up queue metadata on its own database before it honors a
    // transaction's `db`; a cache miss inside `bind(db)` would wait for a
    // pool connection the transaction may be holding. Fill the cache now.
    await boss.findJobs(settings.queue, { id: uuidv7() });
    return {
      jobs: new PgBossTable(settings.schema, table),
      deadJobs: new PgBossTable(settings.schema, deadLetter.table),
      expireInSeconds,
    };
  }

  get queue(): string {
    return this.#settings.queue;
  }

  get deadLetterQueue(): string {
    return this.#settings.deadLetterQueue;
  }

  /**
   * A view whose `push` and `getTurnActivity` run on `db`, the caller's
   * transaction on the database PgBoss uses: a pushed turn reaches workers
   * only if the transaction commits, and activity counts what it has pushed so
   * far. Throws `TurnQueueNotInitializedError` before `initialize`, or the
   * first call of another verb, has opened the queue: pg-boss would read the
   * queue's metadata on a connection of its own, which the pool may not have
   * while the transaction holds one.
   */
  bind(db: Db): TransactionalTurnQueue {
    return this.#phase.bind({
      push: (turn) => this.#push(turn, db),
      getTurnActivity: (conversation) =>
        this.#getTurnActivity(conversation, db),
    });
  }

  async push(turn: TurnRef): Promise<void> {
    await this.#open();
    await this.#push(turn, undefined);
  }

  override async getTurnActivity(
    conversation: Pick<TurnRef, 'chatId' | 'userId'>,
  ): Promise<TurnActivity> {
    await this.#open();
    return this.#getTurnActivity(conversation, undefined);
  }

  /**
   * Pushes `turn` as the job `id`, a UUID. While pg-boss holds a job with that
   * id, a second push of it adds nothing. Ids that grow with push order (UUIDv7)
   * keep FIFO across timestamp ties.
   */
  async pushAs(id: string, turn: TurnRef): Promise<void> {
    await this.#open();
    await this.#send(id, turn, undefined);
  }

  async #push(turn: TurnRef, db: Db | undefined): Promise<void> {
    // pg-boss fetches `ORDER BY priority desc, created_on, id`. A monotonic
    // UUIDv7 job id makes the id tiebreak follow push order, so FIFO survives
    // created_on timestamp ties (millisecond-resolution clocks like PGlite).
    const jobId = uuidv7();
    if (!(await this.#send(jobId, turn, db))) {
      throw new Error(`PgBossTurnQueue job id collision: ${jobId}`);
    }
  }

  /** Whether pg-boss inserted the job: it skips an id it already holds. */
  async #send(id: string, turn: TurnRef, db: Db | undefined): Promise<boolean> {
    const inserted = await this.#boss.send(this.#settings.queue, turn, {
      id,
      singletonKey: turn.chatId,
      db,
    });
    return inserted !== null;
  }

  async #getTurnActivity(
    conversation: Pick<TurnRef, 'chatId' | 'userId'>,
    db: Db | undefined,
  ): Promise<TurnActivity> {
    const jobs = await this.#boss.findJobs<TurnRef>(this.#settings.queue, {
      key: conversation.chatId,
      db,
    });
    const conversationJobs = jobs.filter(
      (job) =>
        job.data.userId === conversation.userId &&
        (job.state === 'created' ||
          job.state === 'retry' ||
          job.state === 'active'),
    );
    if (conversationJobs.some((job) => job.state === 'active')) {
      return 'running';
    }
    return conversationJobs.length > 0 ? 'queued' : 'idle';
  }

  override async getCurrentTurn(
    conversation: Pick<TurnRef, 'chatId' | 'userId'>,
  ): Promise<TurnRef | undefined> {
    await this.#open();
    const jobs = await this.#boss.findJobs<TurnRef>(this.#settings.queue, {
      key: conversation.chatId,
    });
    return jobs
      .filter(
        (job) =>
          job.data.userId === conversation.userId &&
          (job.state === 'active' ||
            job.state === 'created' ||
            job.state === 'retry'),
      )
      .sort(byInterruptOrder)[0]?.data;
  }

  override async cancel(streamId: string): Promise<void> {
    const { jobs, expireInSeconds } = await this.#open();
    this.#rememberCancelIntent(streamId, expireInSeconds * 1_000);
    this.#abortLocal(streamId);
    const queued = (
      await this.#boss.findJobs<TurnRef>(this.#settings.queue, {
        data: { streamId },
        queued: true,
      })
    ).map((job) => job.id);
    // An active row must retain the strict-FIFO key until its handler exits.
    // Delete only rows that are still queued at mutation time: a worker may
    // claim one after findJobs() returns, and pg-boss's public cancel/delete
    // methods do not provide the state predicate needed to close that race.
    // Remote active handlers are stopped by the runtime's durable stream
    // cancellation; their normal handler exit performs commit-driven GC.
    if (queued.length > 0) await this.#withdrawQueued(jobs, queued);

    // Close the inverse race too: a local worker can claim after the first
    // controller scan but before the state-conditional delete.
    this.#abortLocal(streamId);
    const remaining = await this.#boss.findJobs<TurnRef>(this.#settings.queue, {
      data: { streamId },
    });
    if (!remaining.some((job) => job.state === 'active')) {
      this.#forgetCancelIntent(streamId);
    }
  }

  async consume(
    handler: (turn: TurnRef, context: ConsumeContext) => Promise<void>,
    options: ConsumeOptions,
  ): Promise<AsyncDisposable> {
    await this.#open();
    // pg-boss's offWork lets a fetch already in flight finish, so a turn can
    // be claimed after disposal. Such a turn goes back to the queue unrun.
    const disposal = new AbortController();
    const turnWorkerId = await this.#boss.work<TurnRef>(
      this.#settings.queue,
      {
        localConcurrency: options.concurrency ?? 1,
        pollingIntervalSeconds: this.#settings.pollingIntervalSeconds,
      },
      async ([job]) => {
        if (disposal.signal.aborted) {
          await this.#handBack(this.#settings.queue, job.id);
          return;
        }
        const turnState = { parked: false };
        const localAbort = new AbortController();
        const active = this.#active.get(job.data.streamId) ?? new Set();
        active.add(localAbort);
        this.#active.set(job.data.streamId, active);
        if (this.#hasCancelIntent(job.data.streamId)) localAbort.abort();
        try {
          await handler(job.data, {
            signal: AbortSignal.any([job.signal, localAbort.signal]),
            // Parking = self-cancel: a cancelled job stops blocking the chat's
            // key and is revived (original created_on, so original order) by
            // resumeParked(). The worker's completion of a cancelled job is a
            // clean no-op (probe-verified).
            park: async () => {
              turnState.parked = true;
              await this.#boss.cancel(this.#settings.queue, job.id);
            },
          });
        } finally {
          active.delete(localAbort);
          if (active.size === 0) {
            this.#active.delete(job.data.streamId);
            this.#forgetCancelIntent(job.data.streamId);
          }
        }
        // Commit-driven GC. A handler that returns without parking has run its
        // turn to a terminal stream and committed to the chain (the permanent
        // record) — the job is spent, so delete it now instead of leaning on a
        // wall-clock timer (`deleteAfterSeconds: 0` disables that). Deleting an
        // active job from inside its own handler is safe: pg-boss's subsequent
        // completion finds no row and no-ops (probe-verified, zero errors). A
        // parked turn is skipped — it must stay `cancelled` for resumeParked to
        // revive it. A throwing handler is skipped too — the throw propagates to
        // pg-boss and the turn dead-letters.
        if (!turnState.parked) {
          if (job.data.kind === 'recovery') {
            await this.resumeParked(job.data.chatId);
          }
          await this.#boss.deleteJob(this.#settings.queue, job.id);
          await this.#notifySettled(options, job.data);
        }
      },
    );

    const deadWorkerId = await this.#boss.work(
      this.deadLetterQueue,
      {
        includeMetadata: true,
        pollingIntervalSeconds: this.#settings.pollingIntervalSeconds,
      },
      async ([job]: JobWithMetadata<TurnRef>[]) => {
        if (disposal.signal.aborted) {
          await this.#handBack(this.deadLetterQueue, job.id);
          return;
        }
        try {
          await options.onOrphaned(
            job.data,
            // Since pg-boss 12.39 the failed job's error is on sourceOutput;
            // the dead letter's own output no longer carries it.
            orphanError(job.sourceOutput),
          );
        } finally {
          // The failed source job owns the strict-FIFO key. Reconciliation may
          // retry through this DLQ job, but it must never retain that key and
          // wedge every later turn in the conversation.
          if (job.sourceId !== null && job.sourceId !== '') {
            await this.#boss.deleteJob(this.#settings.queue, job.sourceId);
          }
        }
        // The settle runs outside the reconciliation's retry scope: pg-boss
        // retries a rejected DLQ job, which would reconcile the orphan again.
        await this.#boss.complete(this.deadLetterQueue, job.id);
        await this.#notifySettled(options, job.data);
      },
    );

    return {
      [Symbol.asyncDispose]: async () => {
        disposal.abort();
        await this.#boss.offWork(this.#settings.queue, {
          id: turnWorkerId,
          wait: true,
        });
        await this.#boss.offWork(this.deadLetterQueue, {
          id: deadWorkerId,
          wait: true,
        });
      },
    };
  }

  async resumeParked(chatId: string): Promise<void> {
    const { jobs: table } = await this.#open();
    // Revives every cancelled job for the chat. A revived USER-cancelled
    // turn is harmless — the consumer's terminal-stream check skips it —
    // so no parked-vs-cancelled bookkeeping is needed here. A queued recovery
    // runs first; its settlement calls this again while it owns the FIFO key,
    // and a cancel that withdraws it while queued calls this in its place.
    const jobs = await this.#boss.findJobs<TurnRef>(this.#settings.queue, {
      key: chatId,
    });
    if (
      jobs.some(
        (job) => job.state === 'created' && job.data.kind === 'recovery',
      )
    ) {
      return;
    }
    const parked = jobs
      .filter((job) => job.state === 'cancelled')
      .map((job) => job.id);
    if (parked.length > 0) {
      await this.#revive(table, parked);
    }
  }

  /**
   * pg-boss deletes a job only once it has waited past its queue's
   * `retentionSeconds` (keep_until = start_after + retention), and a turn is
   * pushed after its stream is registered, so a stream queued for less than
   * that window still has its job or is about to. The window is read live:
   * an operator may change it on the queue at any time.
   *
   * A turn job holds the stream in any state: parked is cancelled, and a
   * failed one waits for its dead-letter job. A dead-letter job holds it only
   * until it is done: a completed one reconciled its attempt, and a failed
   * one spent its retries on a queue with no dead letter of its own, so
   * neither runs again. A cancelled one is mid hand-back and resumes.
   */
  override async isLost(
    streamId: string,
    queuedSince: number,
  ): Promise<boolean> {
    await this.#open();
    const queue = await this.#boss.getQueue(this.#settings.queue);
    if (queue?.retentionSeconds === undefined) {
      throw new Error(
        `Queue "${this.#settings.queue}" has no retention window`,
      );
    }
    if (Date.now() - queuedSince < queue.retentionSeconds * 1_000) {
      return false;
    }
    const turns = await this.#boss.findJobs(this.#settings.queue, {
      data: { streamId },
    });
    if (turns.length > 0) return false;
    const deadLetters = await this.#boss.findJobs(this.deadLetterQueue, {
      data: { streamId },
    });
    return deadLetters.every(
      (job) => job.state === 'completed' || job.state === 'failed',
    );
  }

  /**
   * pg-boss `resume`, with the job's retention window restarted from now.
   * `resume` keeps the keep_until set at send, so a turn parked past its
   * retention would be deleted by the next maintenance pass before a worker
   * fetches it. The window is the job's own, `keep_until - start_after`, as
   * pg-boss `update` slides it.
   */
  async #revive(table: PgBossTable, ids: string[]): Promise<void> {
    await this.#boss.getDb().executeSql(
      `UPDATE ${table.sql}
       SET completed_on = NULL,
           state = 'created',
           keep_until = now() + (keep_until - start_after)
       WHERE name = $1
         AND id = ANY($2::uuid[])
         AND state = 'cancelled'`,
      [this.#settings.queue, ids],
    );
  }

  override async forget(
    conversation: Pick<TurnRef, 'chatId' | 'userId'>,
  ): Promise<void> {
    const { jobs, deadJobs } = await this.#open();
    const db = this.#boss.getDb();
    await db.executeSql(
      `DELETE FROM ${jobs.sql}
       WHERE name = $1
         AND singleton_key = $2
         AND data->>'userId' = $3
         AND state <> 'active'`,
      [this.#settings.queue, conversation.chatId, conversation.userId],
    );
    await db.executeSql(
      `DELETE FROM ${deadJobs.sql}
       WHERE name = $1
         AND data->>'chatId' = $2
         AND data->>'userId' = $3
         AND state <> 'active'`,
      [this.deadLetterQueue, conversation.chatId, conversation.userId],
    );
  }

  #abortLocal(streamId: string): void {
    for (const controller of this.#active.get(streamId) ?? []) {
      controller.abort();
    }
  }

  #rememberCancelIntent(streamId: string, ttlMs: number): void {
    this.#forgetCancelIntent(streamId);
    const timer = globalThis.setTimeout(
      () => void this.#cancelIntents.delete(streamId),
      ttlMs,
    );
    timer.unref();
    this.#cancelIntents.set(streamId, {
      expiresAt: Date.now() + ttlMs,
      timer,
    });
  }

  #hasCancelIntent(streamId: string): boolean {
    const intent = this.#cancelIntents.get(streamId);
    return intent !== undefined && intent.expiresAt > Date.now();
  }

  #forgetCancelIntent(streamId: string): void {
    globalThis.clearTimeout(this.#cancelIntents.get(streamId)?.timer);
    this.#cancelIntents.delete(streamId);
  }

  /**
   * Returns a claimed job to its queue unrun, in its original order: cancel
   * releases its strict-FIFO key, as parking does, and resume makes it
   * fetchable again with its id, created_on and retry count unchanged.
   * pg-boss's later completion of the job finds it no longer active and
   * changes nothing.
   */
  async #handBack(queue: string, id: string): Promise<void> {
    await this.#boss.cancel(queue, id);
    await this.#boss.resume(queue, id);
  }

  /**
   * Deletes the rows that are still queued. A withdrawn recovery never
   * settles, and its chat's parked turns wait for that settlement, so the
   * withdrawal releases them in its place. A recovery a worker claimed first
   * stays active and releases them when it settles.
   */
  async #withdrawQueued(table: PgBossTable, ids: string[]): Promise<void> {
    const withdrawn = await this.#boss.getDb().executeSql(
      `WITH withdrawn AS (
         DELETE FROM ${table.sql}
         WHERE name = $1
           AND id = ANY($2::uuid[])
           AND state IN ('created', 'retry')
         RETURNING data
       )
       SELECT DISTINCT data->>'chatId' AS "chatId"
       FROM withdrawn
       WHERE data->>'kind' = 'recovery'`,
      [this.#settings.queue, ids],
    );
    for (const row of withdrawn.rows) {
      await this.resumeParked(withdrawnRecoverySchema.parse(row).chatId);
    }
  }

  /**
   * Runs once the delivery's job is complete. pg-boss reports nothing for a
   * handler that rejects after its job is gone or complete, so the queue
   * reports a rejection itself; the turn has settled and is no orphan.
   */
  async #notifySettled(options: ConsumeOptions, turn: TurnRef): Promise<void> {
    try {
      await options.onSettled(turn);
    } catch (error) {
      process.emitWarning(new TurnSettleWarning(error, turn));
    }
  }
}
