import { Backoff } from '@zukhruf/async';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import type {
  ScheduleDelivery,
  ScheduleDeliveryTarget,
  ScheduleExpression,
  SchedulePage,
  ScheduleProvider,
  ScheduleProviderContext,
  ScheduleRecord,
  ScheduleState,
} from 'eve/schedules';
import { hash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pMemoize from 'p-memoize';
import type pg from 'pg';

import { ReceiveRefusedError } from '../channel/receive-refused-error.ts';
import { scheduleDeclaration } from './declaration.ts';
import { ScheduleClockWarning } from './schedule-clock-warning.ts';
import { ScheduleDeliveryWarning } from './schedule-delivery-warning.ts';
import {
  dueAt,
  nextCronFiring,
  singleFiring,
  validateExpression,
} from './timing.ts';

export interface PostgresScheduleProviderOptions {
  /** The host's pool; the provider never ends it. */
  readonly pool: pg.Pool;
}

/** How often each process's clock makes due occurrences and claims them. */
const TICK_MS = 1_000;
/** How long a claim holds an occurrence before another replica may take it over. */
const LEASE_MS = 15_000;
/** How often a running delivery extends its claim. */
const RENEW_MS = 5_000;
/** Deliveries one clock runs at once. */
const IN_FLIGHT = 8;
/** eve's own schedule consumer gives an occurrence ten deliveries (`EVE_SCHEDULE_CONSUMER_MAX_DELIVERIES`). */
const ATTEMPTS = 10;
/** eve's queue trigger retries after five seconds (`createEveScheduleQueueTrigger`). */
const retries = new Backoff({
  initial: 5_000,
  multiplier: 2,
  max: 300_000,
  jitter: { kind: 'equal' },
});
/** eve retries an operation within a request; a day keeps its result well past that. */
const OPERATION_RETENTION = '1 day';

interface ScheduleRow {
  readonly name: string;
  readonly schedule_id: string;
  readonly expression: ScheduleExpression;
  readonly state: ScheduleState;
  readonly created_at: Date;
  readonly updated_at: Date;
}

interface DueRow {
  readonly schedule_id: string;
  readonly expression: ScheduleExpression;
  readonly next_at: Date;
  readonly now: Date;
}

interface ClaimRow {
  readonly execution_id: string;
  readonly schedule_id: string;
  readonly name: string;
  readonly target_key: string;
  readonly collection: string;
  readonly scheduled_at: Date;
  readonly payload: unknown;
  readonly attempts: number;
}

interface HeldTarget {
  readonly key: string;
  readonly collection: string;
  readonly deliver: NonNullable<ScheduleDeliveryTarget['deliver']>;
}

/** When a schedule fires next, or that a one-time schedule whose time has passed never will. */
type Plan =
  | { readonly state: 'active'; readonly nextAt: Date; readonly dueAt: Date }
  | { readonly state: 'completed' };

function plan(
  expression: ScheduleExpression,
  scheduleId: string,
  now: Date,
): Plan {
  const nextAt =
    expression.type === 'cron'
      ? nextCronFiring(expression, now)
      : singleFiring(expression);
  return nextAt <= now
    ? { state: 'completed' }
    : { state: 'active', nextAt, dueAt: dueAt(expression, scheduleId, nextAt) };
}

function record(row: ScheduleRow): ScheduleRecord {
  return {
    name: row.name,
    scheduleId: row.schedule_id,
    expression: row.expression,
    state: row.state,
    createdAt: row.created_at.getTime(),
    updatedAt: row.updated_at.getTime(),
  };
}

function targetKey(key: string, collection: string): string {
  return JSON.stringify([key, collection]);
}

function notFound(name: string): Error {
  return new Error(`Schedule ${JSON.stringify(name)} was not found.`);
}

function listLimit(limit: number | undefined): number {
  if (limit === undefined) return 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error(
      'Schedule list limit must be an integer from 1 through 100.',
    );
  }
  return limit;
}

async function now(client: pg.ClientBase): Promise<Date> {
  const { rows } = await client.query<{ now: Date }>(
    'SELECT clock_timestamp() AS now',
  );
  const row = rows.at(0);
  if (row === undefined) throw new Error('Postgres returned no clock.');
  return row.now;
}

async function transaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Runs `work` once for eve's `operationId`: a retried operation gets the
 * result the first one stored. A concurrent retry waits on the first one's
 * row, then reads its result.
 */
async function idempotent<T>(
  pool: pg.Pool,
  operationId: string,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return transaction(pool, async (client) => {
    const claimed = await client.query(
      `INSERT INTO public.eve_schedule_operations (operation_id, result, created_at)
       VALUES ($1, 'null', clock_timestamp())
       ON CONFLICT (operation_id) DO NOTHING`,
      [operationId],
    );
    if (claimed.rowCount === 0) {
      const { rows } = await client.query<{ result: T }>(
        'SELECT result FROM public.eve_schedule_operations WHERE operation_id = $1',
        [operationId],
      );
      const stored = rows.at(0);
      if (stored === undefined)
        throw new Error('The operation result is gone.');
      return stored.result;
    }
    const result = await work(client);
    await client.query(
      'UPDATE public.eve_schedule_operations SET result = $2 WHERE operation_id = $1',
      [operationId, JSON.stringify(result ?? null)],
    );
    return result;
  });
}

async function setState(
  client: pg.PoolClient,
  context: ScheduleProviderContext,
  name: string,
  state: 'active' | 'inactive',
): Promise<ScheduleRecord> {
  const { rows } = await client.query<ScheduleRow>(
    `SELECT name, schedule_id, expression, state, created_at, updated_at
       FROM public.eve_schedules
      WHERE collection = $1 AND namespace = $2 AND name = $3
      FOR UPDATE`,
    [context.collection, context.namespace, name],
  );
  const row = rows.at(0);
  if (row === undefined) throw notFound(name);
  const next: Plan | { readonly state: 'inactive' } =
    state === 'inactive'
      ? { state }
      : plan(row.expression, row.schedule_id, await now(client));
  const updated = await client.query<ScheduleRow>(
    `UPDATE public.eve_schedules
        SET state = $4, next_at = $5, due_at = $6, updated_at = clock_timestamp()
      WHERE collection = $1 AND namespace = $2 AND name = $3
      RETURNING name, schedule_id, expression, state, created_at, updated_at`,
    [
      context.collection,
      context.namespace,
      name,
      next.state,
      next.state === 'active' ? next.nextAt : null,
      next.state === 'active' ? next.dueAt : null,
    ],
  );
  const result = updated.rows.at(0);
  if (result === undefined) throw notFound(name);
  return record(result);
}

/**
 * Makes an occurrence of each due schedule, at most once per firing: the
 * schedule row is locked while its next firing moves on, and a replica that
 * finds it locked skips it.
 */
async function materialize(pool: pg.Pool): Promise<void> {
  await transaction(pool, async (client) => {
    const { rows } = await client.query<DueRow>(
      `SELECT schedule_id, expression, next_at, clock_timestamp() AS now
         FROM public.eve_schedules
        WHERE state = 'active' AND due_at <= clock_timestamp()
        ORDER BY due_at
        LIMIT 50
        FOR UPDATE SKIP LOCKED`,
    );
    for (const due of rows) {
      await client.query(
        `INSERT INTO public.eve_schedule_occurrences
           (execution_id, schedule_id, scheduled_at, payload, attempts, run_after)
         SELECT $1, schedule_id, $2, payload, 0, clock_timestamp()
           FROM public.eve_schedules WHERE schedule_id = $3
         ON CONFLICT (execution_id) DO NOTHING`,
        [
          `${due.schedule_id}@${due.next_at.toISOString()}`,
          due.next_at,
          due.schedule_id,
        ],
      );
      const next: Plan =
        due.expression.type === 'cron'
          ? plan(due.expression, due.schedule_id, due.now)
          : { state: 'completed' };
      await client.query(
        `UPDATE public.eve_schedules
            SET state = $2, next_at = $3, due_at = $4
          WHERE schedule_id = $1`,
        [
          due.schedule_id,
          next.state,
          next.state === 'active' ? next.nextAt : null,
          next.state === 'active' ? next.dueAt : null,
        ],
      );
    }
  });
}

/**
 * Takes up to `limit` occurrences this process can deliver: those of the
 * collections it holds eve's delivery target for, not held by a live claim.
 */
async function claim(
  pool: pg.Pool,
  held: readonly (readonly [string, string])[],
  holder: string,
  limit: number,
): Promise<ClaimRow[]> {
  const { rows } = await pool.query<ClaimRow>(
    `WITH claimable AS (
       SELECT o.execution_id
         FROM public.eve_schedule_occurrences o
         JOIN public.eve_schedules s ON s.schedule_id = o.schedule_id
        WHERE (s.target_key, s.collection) IN (SELECT * FROM unnest($1::text[], $2::text[]))
          AND o.run_after <= clock_timestamp()
          AND (o.lease_until IS NULL OR o.lease_until < clock_timestamp())
        ORDER BY o.run_after
        LIMIT $4
        FOR UPDATE OF o SKIP LOCKED
     )
     UPDATE public.eve_schedule_occurrences o
        SET holder = $3,
            lease_until = clock_timestamp() + make_interval(secs => $5::double precision / 1000),
            attempts = o.attempts + 1
       FROM claimable, public.eve_schedules s
      WHERE o.execution_id = claimable.execution_id AND s.schedule_id = o.schedule_id
      RETURNING o.execution_id, o.schedule_id, s.name, s.target_key, s.collection,
                o.scheduled_at, o.payload, o.attempts`,
    [
      held.map(([key]) => key),
      held.map(([, collection]) => collection),
      holder,
      limit,
      LEASE_MS,
    ],
  );
  return rows;
}

/**
 * `postgresScheduleProvider({ pool })` stores eve's dynamic schedules in
 * Postgres and fires their occurrences, at least once, from any replica that
 * holds eve's delivery target for the schedule's collection (ADR 0010).
 *
 * eve hands a provider that target only inside a management operation, so a
 * process's clock starts with its first operation, and claims only the
 * collections it has seen. An occurrence's `executionId` stays the same
 * across every retry and replica, so eve's occurrence-keyed sends collapse a
 * repeat into the session the first attempt started. A failed delivery is
 * tried again, ten times in all, unless the channel refused the chat for good
 * (`ReceiveRefusedError`): that occurrence is dropped at once.
 *
 * The host applies `scheduleDeclaration()` before the first operation; the
 * provider checks it and runs no DDL.
 */
export function postgresScheduleProvider(
  options: PostgresScheduleProviderOptions,
): ScheduleProvider {
  const { pool } = options;
  /** eve's delivery target of each collection an operation has passed through this process. */
  const targets = new Map<string, HeldTarget>();
  const declared = pMemoize(() =>
    scheduleDeclaration().check(new NodePostgresQueryable(pool)),
  );
  let inFlight = 0;
  let clockStarted = false;

  const deliver = async (row: ClaimRow, holder: string): Promise<void> => {
    const delivery: ScheduleDelivery = {
      payload: row.payload,
      occurrence: {
        executionId: row.execution_id,
        name: row.name,
        scheduleId: row.schedule_id,
        scheduledAt: row.scheduled_at.toISOString(),
      },
    };
    const renew = setInterval(() => {
      pool
        .query(
          `UPDATE public.eve_schedule_occurrences
              SET lease_until = clock_timestamp() + make_interval(secs => $3::double precision / 1000)
            WHERE execution_id = $1 AND holder = $2`,
          [row.execution_id, holder, LEASE_MS],
        )
        .catch((error: unknown) =>
          process.emitWarning(new ScheduleClockWarning(error)),
        );
    }, RENEW_MS);
    renew.unref();
    try {
      const held = targets.get(targetKey(row.target_key, row.collection));
      if (held === undefined) {
        throw new Error(`No delivery target for ${row.collection}.`);
      }
      await held.deliver(delivery);
      await pool.query(
        'DELETE FROM public.eve_schedule_occurrences WHERE execution_id = $1 AND holder = $2',
        [row.execution_id, holder],
      );
    } catch (error) {
      process.emitWarning(
        new ScheduleDeliveryWarning(row.execution_id, row.attempts, error),
      );
      await (row.attempts >= ATTEMPTS || error instanceof ReceiveRefusedError
        ? pool.query(
            'DELETE FROM public.eve_schedule_occurrences WHERE execution_id = $1 AND holder = $2',
            [row.execution_id, holder],
          )
        : pool.query(
            `UPDATE public.eve_schedule_occurrences
                SET holder = NULL, lease_until = NULL,
                    run_after = clock_timestamp() + make_interval(secs => $3::double precision / 1000)
              WHERE execution_id = $1 AND holder = $2`,
            [row.execution_id, holder, retries.duration(row.attempts - 1)],
          ));
    } finally {
      clearInterval(renew);
    }
  };

  const tick = async (): Promise<void> => {
    await materialize(pool);
    await pool.query(
      `DELETE FROM public.eve_schedule_operations
        WHERE created_at < clock_timestamp() - interval '${OPERATION_RETENTION}'`,
    );
    const limit = IN_FLIGHT - inFlight;
    if (limit <= 0) return;
    const holder = randomUUID();
    const held = [...targets.values()].map(
      ({ key, collection }) => [key, collection] as const,
    );
    for (const row of await claim(pool, held, holder, limit)) {
      inFlight += 1;
      void deliver(row, holder)
        .catch((error: unknown) =>
          process.emitWarning(new ScheduleClockWarning(error)),
        )
        .finally(() => {
          inFlight -= 1;
        });
    }
  };

  const startClock = (): void => {
    if (clockStarted) return;
    clockStarted = true;
    void (async () => {
      for (;;) {
        try {
          await tick();
        } catch (error) {
          process.emitWarning(new ScheduleClockWarning(error));
        }
        await delay(TICK_MS, undefined, { ref: false });
      }
    })();
  };

  /** Every operation: the schema is there, and this process can now deliver the collection. */
  const enter = async (context: ScheduleProviderContext): Promise<void> => {
    await declared();
    const { key, deliver } = context.target;
    if (deliver !== undefined) {
      const { collection } = context;
      targets.set(targetKey(key, collection), { key, collection, deliver });
      startClock();
    }
  };

  return {
    kind: 'postgres',

    validateExpression,

    async create(context, schedule) {
      await enter(context);
      return idempotent(pool, context.operationId, async (client) => {
        const scheduleId = `pg_${randomUUID()}`;
        const next = plan(schedule.expression, scheduleId, await now(client));
        const { rows } = await client.query<ScheduleRow>(
          `INSERT INTO public.eve_schedules
             (collection, namespace, name, schedule_id, target_key, expression, payload,
              state, next_at, due_at, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, clock_timestamp(), clock_timestamp())
           ON CONFLICT (collection, namespace, name) DO NOTHING
           RETURNING name, schedule_id, expression, state, created_at, updated_at`,
          [
            context.collection,
            context.namespace,
            schedule.name,
            scheduleId,
            context.target.key,
            JSON.stringify(schedule.expression),
            JSON.stringify(schedule.payload),
            next.state,
            next.state === 'active' ? next.nextAt : null,
            next.state === 'active' ? next.dueAt : null,
          ],
        );
        const row = rows.at(0);
        if (row === undefined) {
          throw new Error(
            `Schedule ${JSON.stringify(schedule.name)} already exists.`,
          );
        }
        return record(row);
      });
    },

    async list(context, query): Promise<SchedulePage> {
      await enter(context);
      const limit = listLimit(query.limit);
      const after =
        query.cursor === undefined
          ? null
          : Buffer.from(query.cursor, 'base64url').toString('utf8');
      const { rows } = await pool.query<ScheduleRow>(
        `SELECT name, schedule_id, expression, state, created_at, updated_at
           FROM public.eve_schedules
          WHERE collection = $1 AND namespace = $2 AND ($3::text IS NULL OR name > $3)
          ORDER BY name
          LIMIT $4`,
        [context.collection, context.namespace, after, limit + 1],
      );
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        data: page.map(record),
        cursor:
          rows.length > limit && last !== undefined
            ? Buffer.from(last.name, 'utf8').toString('base64url')
            : null,
      };
    },

    async get(context, name) {
      await enter(context);
      const { rows } = await pool.query<ScheduleRow>(
        `SELECT name, schedule_id, expression, state, created_at, updated_at
           FROM public.eve_schedules
          WHERE collection = $1 AND namespace = $2 AND name = $3`,
        [context.collection, context.namespace, name],
      );
      const row = rows.at(0);
      return row === undefined ? null : record(row);
    },

    async update(context, name, patch) {
      await enter(context);
      return idempotent(pool, context.operationId, async (client) => {
        const { rows } = await client.query<ScheduleRow>(
          `SELECT name, schedule_id, expression, state, created_at, updated_at
             FROM public.eve_schedules
            WHERE collection = $1 AND namespace = $2 AND name = $3
            FOR UPDATE`,
          [context.collection, context.namespace, name],
        );
        const row = rows.at(0);
        if (row === undefined) throw notFound(name);
        // New timing moves an active schedule's next firing; an inactive or
        // completed one keeps its state, so only `enable` starts it again.
        const replanned =
          row.state === 'active' && patch.expression !== undefined
            ? plan(patch.expression, row.schedule_id, await now(client))
            : undefined;
        const updated = await client.query<ScheduleRow>(
          `UPDATE public.eve_schedules
              SET expression = $4,
                  payload = COALESCE($5::jsonb, payload),
                  state = COALESCE($6, state),
                  next_at = CASE WHEN $6::text IS NULL THEN next_at ELSE $7 END,
                  due_at = CASE WHEN $6::text IS NULL THEN due_at ELSE $8 END,
                  updated_at = clock_timestamp()
            WHERE collection = $1 AND namespace = $2 AND name = $3
            RETURNING name, schedule_id, expression, state, created_at, updated_at`,
          [
            context.collection,
            context.namespace,
            name,
            JSON.stringify(patch.expression ?? row.expression),
            patch.payload === undefined ? null : JSON.stringify(patch.payload),
            replanned?.state ?? null,
            replanned?.state === 'active' ? replanned.nextAt : null,
            replanned?.state === 'active' ? replanned.dueAt : null,
          ],
        );
        const result = updated.rows.at(0);
        if (result === undefined) throw notFound(name);
        return record(result);
      });
    },

    async enable(context, name) {
      await enter(context);
      return idempotent(pool, context.operationId, (client) =>
        setState(client, context, name, 'active'),
      );
    },

    async disable(context, name) {
      await enter(context);
      return idempotent(pool, context.operationId, (client) =>
        setState(client, context, name, 'inactive'),
      );
    },

    async invoke(context, name) {
      await enter(context);
      await idempotent(pool, context.operationId, async (client) => {
        const inserted = await client.query(
          `INSERT INTO public.eve_schedule_occurrences
             (execution_id, schedule_id, scheduled_at, payload, attempts, run_after)
           SELECT $4, schedule_id, clock_timestamp(), payload, 0, clock_timestamp()
             FROM public.eve_schedules
            WHERE collection = $1 AND namespace = $2 AND name = $3 AND state <> 'completed'`,
          [
            context.collection,
            context.namespace,
            name,
            `manual_${hash('sha256', context.operationId, 'base64url')}`,
          ],
        );
        if (inserted.rowCount === 0) {
          throw new Error(
            `Schedule ${JSON.stringify(name)} was not found or is completed.`,
          );
        }
        return null;
      });
    },

    async delete(context, name) {
      await enter(context);
      return idempotent(pool, context.operationId, async (client) => {
        const deleted = await client.query(
          `DELETE FROM public.eve_schedules
            WHERE collection = $1 AND namespace = $2 AND name = $3`,
          [context.collection, context.namespace, name],
        );
        return deleted.rowCount === 1;
      });
    },
  };
}
