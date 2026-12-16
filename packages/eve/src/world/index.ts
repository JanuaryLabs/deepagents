import { createWorld } from '@workflow/world-postgres';
import type pg from 'pg';

export interface HostWorldOptions {
  /** The world's own pool, sized for Graphile Worker: max >= queueConcurrency + 2. Never ended here. */
  readonly pool: pg.Pool;
  /** Unique per build. Required: an unpinned world strands sessions on upgrade. */
  readonly deploymentId: string;
  readonly queueConcurrency: number;
  /** Same value on every process; eve's docs give 30 for more than one process. */
  readonly jobLockStaleSeconds: number;
  /** Read only to refuse world settings that break this design. */
  readonly env: NodeJS.ProcessEnv;
}

/** world-postgres's own world, whose `start()` first runs the connection budget check. */
export type HostWorld = ReturnType<typeof createWorld>;

export type WorldBootRefusal =
  | { readonly reason: 'deployment-id'; readonly deploymentId: string }
  | {
      readonly reason: 'pool';
      readonly max: number;
      readonly queueConcurrency: number;
    }
  | {
      readonly reason: 'connection-budget';
      readonly free: number;
      readonly needed: number;
    }
  | { readonly reason: 'setting'; readonly name: string };

export class WorldBootError extends Error {
  readonly detail: WorldBootRefusal;

  constructor(detail: WorldBootRefusal) {
    super(describe(detail));
    this.name = 'WorldBootError';
    this.detail = detail;
  }
}

function describe(detail: WorldBootRefusal): string {
  switch (detail.reason) {
    case 'deployment-id': {
      return `The world needs a deployment id unique per build, got ${JSON.stringify(detail.deploymentId)}.`;
    }
    case 'pool': {
      return `The world's pool holds ${detail.max} connections; Graphile Worker needs at least queueConcurrency + 2 = ${detail.queueConcurrency + 2}.`;
    }
    case 'connection-budget': {
      return `Postgres has ${detail.free} free connections; this process needs ${detail.needed}.`;
    }
    case 'setting': {
      return `${detail.name} must stay unset: it breaks the eve host's design (ADR 0004).`;
    }
  }
}

/**
 * Retention deletes the run data the mirror reads (kept forever, owner decision 3),
 * invoke stops messages from waking sessions on another deployment, and skip-workers
 * leaves a process that executes queued work without workers.
 */
const bannedSettings = [
  'WORKFLOW_POSTGRES_DATA_RETENTION_DAYS',
  'WORKFLOW_POSTGRES_METADATA_RETENTION_DAYS',
  'WORKFLOW_POSTGRES_INVOKE',
  'WORKFLOW_POSTGRES_SKIP_WORKERS',
] as const;

/** The 2 `LISTEN` clients world-postgres opens beside the pool, with a copy of its config. */
const listenClients = 2;

function maxOf(pool: pg.Pool): number {
  // pg-pool's constructor always sets `options.max` (10 when left out); its types keep it optional.
  return pool.options.max ?? 10;
}

/** The connections the given pools hold in one process: each pool's max, plus the world's 2 LISTEN clients. */
export function connectionBudget(world: pg.Pool, ...others: pg.Pool[]): number {
  return [world, ...others].reduce(
    (sum, pool) => sum + maxOf(pool),
    listenClients,
  );
}

export function createHostWorld(options: HostWorldOptions): HostWorld {
  const { pool, deploymentId, queueConcurrency, jobLockStaleSeconds, env } =
    options;
  if (deploymentId === '' || deploymentId === 'latest') {
    throw new WorldBootError({ reason: 'deployment-id', deploymentId });
  }
  const max = maxOf(pool);
  if (queueConcurrency > max - 2) {
    throw new WorldBootError({ reason: 'pool', max, queueConcurrency });
  }
  const banned = bannedSettings.find((name) => env[name] !== undefined);
  if (banned !== undefined) {
    throw new WorldBootError({ reason: 'setting', name: banned });
  }
  const world = createWorld({
    pool,
    deploymentId,
    queueConcurrency,
    jobLockStaleSeconds,
  });
  return {
    ...world,
    async start() {
      // A predicting check on purpose: the trial (open connections until the
      // database refuses one) would take connections from running processes.
      const free = await freeConnections(pool);
      const needed = connectionBudget(pool);
      if (free < needed) {
        throw new WorldBootError({ reason: 'connection-budget', free, needed });
      }
      await world.start();
    },
  };
}

async function freeConnections(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ free: number }>(
    `SELECT current_setting('max_connections')::int
            - (SELECT count(*)::int FROM pg_stat_activity
               WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()) AS free`,
  );
  return rows[0].free;
}
