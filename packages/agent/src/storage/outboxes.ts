import type { SqliteDatabase } from '@zukhruf/database/sqlite';
import { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import type { PgBoss } from 'pg-boss';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';

import type { PgBossTurnQueue } from '../queue/pg-boss.turn-queue.ts';
import type { SettleIntent } from '../queue/settle-intent.ts';
import type { TurnRef } from '../queue/turn-queue.ts';
import type { Wake } from '../queue/wake-scheduler.ts';
import type { SandboxIdleWake } from '../sandbox/sandbox-idle-wake.ts';

// SQLite stores the text of each CREATE and @zukhruf/schema-drift compares
// its tokens, so a change of a token after an object name is drift.
const declaration = new SqliteDeclaration(
  [
    `CREATE TABLE zukhruf_turn_outbox (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL UNIQUE,
    chat_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    stream_id TEXT NOT NULL,
    turn TEXT NOT NULL
  )`,
    `CREATE INDEX zukhruf_turn_outbox_conversation
    ON zukhruf_turn_outbox (chat_id, user_id, sequence)`,
    `CREATE TABLE zukhruf_settle_outbox (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL UNIQUE,
    queue TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    intent TEXT NOT NULL
  )`,
    `CREATE TABLE zukhruf_wake_outbox (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL UNIQUE,
    queue TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    run_at INTEGER NOT NULL,
    data TEXT NOT NULL
  )`,
  ],
  { name: '@deepagents/agent/turn-outbox' },
);

const turnRowSchema = z.object({ jobId: z.string(), turn: z.string() });

const settleRowSchema = z.object({
  jobId: z.string(),
  queue: z.string(),
  intent: z.string(),
});

const wakeRowSchema = z.object({
  jobId: z.string(),
  queue: z.string(),
  runAt: z.number(),
  data: z.string(),
});

// A row is what the `add` of its outbox wrote from a typed value. These
// schemas only name that type: the read checks nothing, because a row it
// refused would stay the oldest and stop every later drain. A check belongs in
// `add`, before the commit.
const turnSchema = z.custom<TurnRef>();
const settleIntentSchema = z.custom<SettleIntent>();
const idleWakeSchema = z.custom<SandboxIdleWake>();

export type Conversation = Pick<TurnRef, 'chatId' | 'userId'>;

/** One row of an outbox, as the pg-boss job that it becomes. */
interface OutboxedJob {
  /** The pg-boss job id that `send` gives the job, so a second `send` of the row adds nothing. */
  readonly jobId: string;
  send(): Promise<unknown>;
}

/**
 * Jobs committed in one SQLite table and not yet sent to pg-boss. Each method
 * runs synchronously on the storage's connection, so inside an admission it
 * reads and writes in the admission's transaction.
 */
export abstract class Outbox {
  /** The tables of the three outboxes. The host applies them with `rows: 'keep'` and checks them before it builds an outbox. */
  static readonly declaration = declaration;

  protected readonly database: SqliteDatabase;
  protected abstract readonly table: string;

  constructor(database: SqliteDatabase) {
    this.database = database;
  }

  /** The row that was added first, as its job. */
  abstract oldest(): OutboxedJob | undefined;

  remove(jobId: string): void {
    this.database.connection
      .prepare(`DELETE FROM ${this.table} WHERE job_id = ?`)
      .run(jobId);
  }

  /** Removes the conversation's rows, as deleting its chat does. */
  removeConversation(conversation: Conversation): void {
    this.database.connection
      .prepare(`DELETE FROM ${this.table} WHERE chat_id = ? AND user_id = ?`)
      .run(conversation.chatId, conversation.userId);
  }

  /** `columns`, a select list, of the row that was added first. */
  protected oldestRow(columns: string) {
    return this.database.connection
      .prepare(
        `SELECT ${columns} FROM ${this.table}
         ORDER BY sequence LIMIT 1`,
      )
      .get();
  }
}

/** The turns: a row keeps its chat's FIFO order and counts as queued work. */
export class TurnOutbox extends Outbox {
  protected readonly table = 'zukhruf_turn_outbox';
  readonly #queue: PgBossTurnQueue;

  constructor(database: SqliteDatabase, queue: PgBossTurnQueue) {
    super(database);
    this.#queue = queue;
  }

  add(turn: TurnRef): void {
    // A UUIDv7 grows with push order, which pg-boss uses to break created_on ties.
    this.database.connection
      .prepare(
        `INSERT INTO zukhruf_turn_outbox (job_id, chat_id, user_id, stream_id, turn)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        uuidv7(),
        turn.chatId,
        turn.userId,
        turn.streamId,
        JSON.stringify(turn),
      );
  }

  oldest(): OutboxedJob | undefined {
    const row = this.oldestRow('job_id AS jobId, turn');
    if (row === undefined) return undefined;
    const { jobId, turn } = this.#read(row);
    return { jobId, send: () => this.#queue.pushAs(jobId, turn) };
  }

  oldestIn(conversation: Conversation): TurnRef | undefined {
    const row = this.database.connection
      .prepare(
        `SELECT job_id AS jobId, turn FROM zukhruf_turn_outbox
         WHERE chat_id = ? AND user_id = ?
         ORDER BY sequence LIMIT 1`,
      )
      .get(conversation.chatId, conversation.userId);
    return row === undefined ? undefined : this.#read(row).turn;
  }

  holds(conversation: Conversation): boolean {
    return (
      this.database.connection
        .prepare(
          `SELECT 1 FROM zukhruf_turn_outbox
           WHERE chat_id = ? AND user_id = ? LIMIT 1`,
        )
        .get(conversation.chatId, conversation.userId) !== undefined
    );
  }

  holdsStream(streamId: string): boolean {
    return (
      this.database.connection
        .prepare(
          'SELECT 1 FROM zukhruf_turn_outbox WHERE stream_id = ? LIMIT 1',
        )
        .get(streamId) !== undefined
    );
  }

  removeStream(streamId: string): void {
    this.database.connection
      .prepare('DELETE FROM zukhruf_turn_outbox WHERE stream_id = ?')
      .run(streamId);
  }

  #read(row: object): { jobId: string; turn: TurnRef } {
    const { jobId, turn } = turnRowSchema.parse(row);
    return { jobId, turn: turnSchema.parse(JSON.parse(turn)) };
  }
}

/** The settle intents: a row only names the queue it goes to, and is due at once. */
export class SettleOutbox extends Outbox {
  protected readonly table = 'zukhruf_settle_outbox';
  readonly #boss: PgBoss;

  constructor(database: SqliteDatabase, boss: PgBoss) {
    super(database);
    this.#boss = boss;
  }

  /** Adds `intent` for `queue` as the job `jobId`, unless the outbox already holds that job. */
  add(queue: string, jobId: string, intent: SettleIntent): void {
    this.database.connection
      .prepare(
        `INSERT INTO zukhruf_settle_outbox (job_id, queue, chat_id, user_id, intent)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT (job_id) DO NOTHING`,
      )
      .run(
        jobId,
        queue,
        intent.conversation.chatId,
        intent.conversation.userId,
        JSON.stringify(intent),
      );
  }

  oldest(): OutboxedJob | undefined {
    const row = this.oldestRow('job_id AS jobId, queue, intent');
    if (row === undefined) return undefined;
    const { jobId, queue, intent } = settleRowSchema.parse(row);
    const payload = settleIntentSchema.parse(JSON.parse(intent));
    return {
      jobId,
      send: () => this.#boss.send(queue, payload, { id: jobId }),
    };
  }
}

/** The sandbox idle wakes: a row names the queue it goes to and its due time. */
export class WakeOutbox extends Outbox {
  protected readonly table = 'zukhruf_wake_outbox';
  readonly #boss: PgBoss;

  constructor(database: SqliteDatabase, boss: PgBoss) {
    super(database);
    this.#boss = boss;
  }

  /** Adds `wake` for `queue` as the job of its id, unless the outbox already holds that job. */
  add(queue: string, wake: Wake<SandboxIdleWake>): void {
    this.database.connection
      .prepare(
        `INSERT INTO zukhruf_wake_outbox (job_id, queue, chat_id, user_id, run_at, data)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (job_id) DO NOTHING`,
      )
      .run(
        wake.id,
        queue,
        wake.data.conversation.chatId,
        wake.data.conversation.userId,
        wake.runAt.getTime(),
        JSON.stringify(wake.data),
      );
  }

  oldest(): OutboxedJob | undefined {
    const row = this.oldestRow('job_id AS jobId, queue, run_at AS runAt, data');
    if (row === undefined) return undefined;
    const { jobId, queue, runAt, data } = wakeRowSchema.parse(row);
    const payload = idleWakeSchema.parse(JSON.parse(data));
    return {
      jobId,
      send: () =>
        this.#boss.sendAfter(queue, payload, { id: jobId }, new Date(runAt)),
    };
  }
}
