import { Backoff } from '@zukhruf/async';
import { LeaderSelector, type Term } from '@zukhruf/election';
import { Mutex, MutexElection } from '@zukhruf/mutex';
import { PostgresStore } from '@zukhruf/mutex/postgres';
import type { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/postgres';
import type { Client, SessionStreamEvent } from 'eve/client';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type pg from 'pg';
import { z } from 'zod';

import { PostgresStoreDatabase } from '@deepagents/context';
import {
  type ConversationId,
  type ConversationStatusEvent,
  type ConversationStatusFacts,
  type SessionTurnStatus,
  decideConversationStatus,
} from '@deepagents/sessions';

import { declaration } from './declaration.ts';
import { RetentionNotDefaultError } from './retention-not-default-error.ts';

/** How often a leader looks for newly registered sessions, and a subscriber re-reads the feed without a wake. */
const POLL_MS = 500;

const turnStatus = {
  completed: 'completed',
  failed: 'failed',
  cancelled: 'interrupted',
} as const satisfies Record<string, SessionTurnStatus>;

const retentionRow = z.object({ retention: z.string().nullable() });
const openRow = z.object({ session_id: z.string(), next_line: z.number() });
const fencedRow = z.object({
  chat_id: z.string(),
  user_id: z.string(),
  status: z.unknown(),
});
const xminRow = z.object({ xid: z.string() });
const feedRow = z.object({
  id: z.string(),
  xid: z.string(),
  event: z.custom<ConversationStatusEvent>(),
});

export interface SessionMirrorOptions {
  /** A host pool on the world's database: the mirror's tables, its leader lock and the runs' retention. Never ended here. */
  readonly pool: pg.Pool;
  /** Reads each session's stream, with credentials that reach every session. */
  readonly client: Client;
  /** The schema of the mirror's tables and of the leader lock's sequence. Default: `public`. */
  readonly schema?: string;
}

/** The session's leader lost its term: a newer one already wrote this session. */
class StaleTermError extends Error {
  constructor(sessionId: string, epoch: bigint) {
    super(`The term of epoch ${epoch} no longer leads session ${sessionId}`);
    this.name = 'StaleTermError';
  }
}

/** Following one session failed; the leader follows it again from its stored line. */
class MirrorFollowWarning extends Error {
  readonly code = 'DEEPAGENTS_EVE_MIRROR_FOLLOW_FAILED';

  constructor(sessionId: string, failure: unknown) {
    super(
      `Following eve session ${sessionId} failed: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.name = 'MirrorFollowWarning';
  }
}

/**
 * The only writer of our copy of eve sessions: the registry, each stream
 * line keyed `(sessionId, line, index)`, and the status feed (ADR 0006).
 */
export class SessionMirror implements AsyncDisposable {
  readonly #pool: pg.Pool;
  readonly #client: Client;
  readonly #database: PostgresStoreDatabase;
  readonly #mutex: Mutex;
  readonly #channel: string;
  readonly #closing = new AbortController();

  private constructor(
    options: SessionMirrorOptions,
    database: PostgresStoreDatabase,
    mutex: Mutex,
  ) {
    this.#pool = options.pool;
    this.#client = options.client;
    this.#database = database;
    this.#mutex = mutex;
    this.#channel = `eve_mirror_feed:${database.schema}`;
  }

  /**
   * The mirror's tables in `schema`. The host applies it with `rows: 'keep'`,
   * and runs `PostgresStore.install` of `@zukhruf/mutex/postgres` on the same
   * schema, before the mirror opens.
   */
  static declaration(schema = 'public'): PostgresDeclaration {
    return declaration(schema);
  }

  /** Opens the mirror. Throws `SchemaDriftError` when the schema does not hold its tables or the lock's sequence; runs no DDL. */
  static async open(options: SessionMirrorOptions): Promise<SessionMirror> {
    const database = new PostgresStoreDatabase(options.pool, options.schema);
    await declaration(database.schema).check(
      new NodePostgresQueryable(options.pool),
    );
    const store = await PostgresStore.open({
      connect: () => options.pool.connect(),
      schema: database.schema,
      heartbeatInterval: 5_000,
      clock: globalThis,
    });
    return new SessionMirror(options, database, new Mutex(store));
  }

  /** Before the first send: the session's lines are followed from line 0. */
  async register(root: {
    readonly sessionId: string;
    readonly conversation: ConversationId;
  }): Promise<void> {
    await refuseRetention(this.#database, root.sessionId);
    await this.#database.query(
      `INSERT INTO ${this.#table('sessions')}
         (session_id, chat_id, user_id, parent_session_id, next_line, status, ended, epoch)
       VALUES ($1, $2, $3, NULL, 0, NULL, false, 0)
       ON CONFLICT (session_id) DO NOTHING`,
      [root.sessionId, root.conversation.chatId, root.conversation.userId],
    );
  }

  /**
   * Campaigns for the mirror's leadership and, while it leads, follows every
   * open session. Resolves when `signal` aborts or the mirror is disposed;
   * rejects with `RetentionNotDefaultError` when a child's retention is not
   * `"default"`.
   */
  async run(signal: AbortSignal): Promise<void> {
    const stop = AbortSignal.any([signal, this.#closing.signal]);
    const refused = Promise.withResolvers<never>();
    await using selector = LeaderSelector.start(
      new MutexElection({
        key: this.#mutex.key(`eve-mirror:${this.#database.schema}`),
        clock: globalThis,
      }),
      {
        takeLeadership: async (term, leading) => {
          try {
            await this.#lead(term, leading);
          } catch (error) {
            if (error instanceof RetentionNotDefaultError) {
              refused.reject(error);
            }
            throw error;
          }
        },
      },
      {
        autoRequeue: {
          backoff: new Backoff({
            initial: POLL_MS,
            multiplier: 2,
            max: 10_000,
            jitter: { kind: 'full' },
          }),
          clock: globalThis,
        },
      },
    );
    await Promise.race([
      stop.aborted ? undefined : once(stop, 'abort'),
      selector.ended,
      refused.promise,
    ]);
  }

  /** The status feed, from the shared feed table, on any process, from now until `signal` aborts. */
  async *subscribe(
    signal: AbortSignal,
  ): AsyncGenerator<ConversationStatusEvent> {
    const stop = AbortSignal.any([signal, this.#closing.signal]);
    const listener = await this.#pool.connect();
    let wake = Promise.withResolvers<void>();
    const onNotification = () => wake.resolve();
    listener.on('notification', onNotification);
    using listening = new DisposableStack();
    // Destroyed, not returned: a pooled connection must not keep listening.
    listening.defer(() => {
      listener.off('notification', onNotification);
      listener.release(true);
    });
    await listener.query(`LISTEN "${this.#channel}"`);
    // Every transaction below the snapshot's xmin has ended, and every
    // later one gets a higher id: reading (xid, id) in order, only below
    // xmin, never skips a row that commits late.
    const [start] = await this.#database.rows(
      xminRow,
      `SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS xid`,
    );
    let cursor = { xid: start.xid, id: '0' };
    while (!stop.aborted) {
      wake = Promise.withResolvers<void>();
      const rows = await this.#database.rows(
        feedRow,
        `SELECT id::text AS id, xid::text AS xid, event
           FROM ${this.#table('feed')}
          WHERE (xid, id) > ($1::xid8, $2::bigint)
            AND xid < pg_snapshot_xmin(pg_current_snapshot())
          ORDER BY xid, id`,
        [cursor.xid, cursor.id],
      );
      for (const row of rows) {
        cursor = { xid: row.xid, id: row.id };
        yield row.event;
      }
      if (rows.length === 0) {
        await Promise.race([
          wake.promise,
          delay(POLL_MS, undefined, { signal: stop }),
        ]);
      }
    }
    stop.throwIfAborted();
  }

  /** Stops `run` and every subscription. */
  async [Symbol.asyncDispose](): Promise<void> {
    this.#closing.abort();
  }

  async #lead(term: Term, signal: AbortSignal): Promise<void> {
    const following = new Map<string, Promise<void>>();
    let refusal: RetentionNotDefaultError | undefined;
    while (!signal.aborted && refusal === undefined) {
      const open = await this.#database.rows(
        openRow,
        `SELECT session_id, next_line FROM ${this.#table('sessions')} WHERE NOT ended`,
      );
      for (const { session_id: sessionId, next_line: from } of open) {
        if (following.has(sessionId)) continue;
        const followed = this.#follow(sessionId, from, term.epoch, signal)
          .catch((error: unknown) => {
            if (error instanceof RetentionNotDefaultError) refusal = error;
            else if (!signal.aborted) {
              process.emitWarning(new MirrorFollowWarning(sessionId, error));
            }
          })
          .finally(() => following.delete(sessionId));
        following.set(sessionId, followed);
      }
      await Promise.race([
        delay(POLL_MS, undefined, { signal }).catch((error: unknown) => {
          if (!signal.aborted) throw error;
        }),
        ...following.values(),
      ]);
    }
    await Promise.all(following.values());
    if (refusal !== undefined) throw refusal;
  }

  async #follow(
    sessionId: string,
    from: number,
    epoch: bigint,
    signal: AbortSignal,
  ): Promise<void> {
    const session = this.#client.sessions.attach(sessionId, {
      streamIndex: from,
    });
    let line: SessionStreamEvent[] = [];
    for await (const event of session.stream({ startIndex: from, signal })) {
      line.push(event);
      if (event.meta.endOfLine === false) continue;
      await this.#commit(sessionId, line, epoch);
      line = [];
    }
  }

  /** One whole line, its feed rows and the cursor, in one transaction under the term's epoch. */
  async #commit(
    sessionId: string,
    line: readonly SessionStreamEvent[],
    epoch: bigint,
  ): Promise<void> {
    const last = line.at(-1);
    if (last === undefined) return;
    await this.#database.transaction(async (tx) => {
      const db = this.#database.bind(tx);
      const [session] = await db.rows(
        fencedRow,
        `UPDATE ${this.#table('sessions')} SET epoch = $2::numeric
          WHERE session_id = $1 AND epoch <= $2::numeric
          RETURNING chat_id, user_id, status`,
        [sessionId, epoch.toString()],
      );
      if (session === undefined) throw new StaleTermError(sessionId, epoch);
      const conversation = { chatId: session.chat_id, userId: session.user_id };
      let status = session.status;
      let ended = false;
      let fed = false;
      for (const event of line) {
        const { line: at, index } = event.meta.position;
        const inserted = await db.query(
          `INSERT INTO ${this.#table('lines')} (session_id, line, idx, event)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (session_id, line, idx) DO NOTHING`,
          [sessionId, at, index, JSON.stringify(event)],
        );
        if (inserted.rowCount === 0) continue;
        if (event.type === 'child.opened') {
          await refuseRetention(db, event.data.sessionId);
          await db.query(
            `INSERT INTO ${this.#table('sessions')}
               (session_id, chat_id, user_id, parent_session_id, next_line, status, ended, epoch)
             VALUES ($1, $1, $2, $3, 0, NULL, false, 0)
             ON CONFLICT (session_id) DO NOTHING`,
            [event.data.sessionId, conversation.userId, sessionId],
          );
        }
        if (event.type === 'session.ended') ended = true;
        const facts = statusFacts(event);
        if (facts === undefined) continue;
        const next = decideConversationStatus(facts);
        if (isDeepStrictEqual(next, status)) continue;
        status = next;
        const change: ConversationStatusEvent = {
          type: 'change',
          conversation,
          status: next,
        };
        await db.query(
          `INSERT INTO ${this.#table('feed')} (event) VALUES ($1)`,
          [JSON.stringify(change)],
        );
        fed = true;
      }
      await db.query(
        `UPDATE ${this.#table('sessions')}
            SET next_line = GREATEST(next_line, $2), status = $3, ended = ended OR $4
          WHERE session_id = $1`,
        [
          sessionId,
          last.meta.next ?? last.meta.position.line + 1,
          JSON.stringify(status),
          ended,
        ],
      );
      if (fed) await db.query(`SELECT pg_notify($1, '')`, [this.#channel]);
    });
  }

  #table(name: 'sessions' | 'lines' | 'feed'): string {
    return this.#database.table(`eve_mirror_${name}`);
  }
}

/** The status facts an event decides, or `undefined` when it decides none. */
function statusFacts(
  event: SessionStreamEvent,
): ConversationStatusFacts | undefined {
  if (event.type === 'turn.started') return { activity: 'running' };
  if (event.type === 'turn.settled') {
    return {
      activity: 'idle',
      head: undefined,
      lastTurn: turnStatus[event.data.outcome],
    };
  }
  return undefined;
}

/** Reads the run's `$retention` from the world's runs table (Open R8): absent or `"default"` keeps its data. */
async function refuseRetention(
  database: PostgresStoreDatabase,
  sessionId: string,
): Promise<void> {
  const [run] = await database.rows(
    retentionRow,
    `SELECT attributes->>'$retention' AS retention
       FROM workflow.workflow_runs WHERE id = $1`,
    [sessionId],
  );
  if (run === undefined) throw new Error(`eve has no run ${sessionId}`);
  if (run.retention !== null && run.retention !== 'default') {
    throw new RetentionNotDefaultError(sessionId, run.retention);
  }
}
