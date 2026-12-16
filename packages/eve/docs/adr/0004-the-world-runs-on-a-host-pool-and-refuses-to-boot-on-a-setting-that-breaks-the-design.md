# The world runs on a host pool and refuses to boot on a setting that breaks the design

Status: accepted by Ezz on 2026-12-16 (#8794 step 0 paper review: all ten ADRs approved).

## Context

eve selects its world by a package specifier in `experimental.workflow.world` and calls the package's factory with no arguments; a relative path is refused (probe-setup, Refusal 2). World-postgres `createWorld(options)` takes a `pool`, and every option left out falls back to its environment variable (`config.d.ts`). The memory "Postgres: host Pool only" says a package takes the host's `pg.Pool` and never ends it.

Facts that each break a multi-host deployment when they are wrong (read in eve 1.16.0's docs and world-postgres 5.6.3's `config.d.ts`, measured in the probes):

- Without `deploymentId` the runs are unpinned, and upgrading eve without deployment routing strands sessions (`self-hosted-operations.md:12`, `postgres-multi-deployment.md:12`). `postgres` is reserved and `latest` is refused by eve; world-postgres's `assertValidDeploymentId` refuses the rest of the bad ids (characters, `postgres`, 72 characters with the default prefix).
- Graphile Worker needs a pool of at least the worker concurrency plus 2 (`workflow-worlds.md:86`).
- A process holds its pool's `max` plus 2 dedicated `LISTEN` clients outside the pool: 22 at max 20 (probe-setup, `pg_stat_activity`). Several draining deployments add up (`postgres-multi-deployment.md:42`).
- `jobLockStaleSeconds` decides how fast another process takes over a crashed worker's job: 300 s by default; the docs give 30 when more than one process shares the database, the same on every process.
- `WORKFLOW_POSTGRES_DATA_RETENTION_DAYS` and `WORKFLOW_POSTGRES_METADATA_RETENTION_DAYS` delete finished runs' data and rows. The owner ruled on 2026-12-16 to keep run data forever (decision 3), because that value is the longest mirror outage we survive (ADR 0006).
- `WORKFLOW_POSTGRES_INVOKE` must stay unset so messages can wake sessions on another deployment, and `WORKFLOW_POSTGRES_SKIP_WORKERS` must stay unset on processes that execute queued work (`postgres-multi-deployment.md:23`).

## Decision

- Each host keeps a local workspace package, `world/`, whose default export builds the host's pool and returns `createHostWorld({ pool, deploymentId, queueConcurrency, jobLockStaleSeconds, env })`. R4 decides whether a subpath of this package can replace it.
- Every option is required. `deploymentId` and `jobLockStaleSeconds` have no default here, because a default is the bug (zukhruf ADR 0004: env and clock are required inputs). Retention, invoke and skip-workers are not options at all.
- `createHostWorld` refuses, with `WorldBootError`, before it builds the world: an empty id or `latest`; `queueConcurrency > pool.options.max - 2`; any of the four banned variables set in `env`. It then calls world-postgres's `createWorld`, which throws its own error for the other bad ids; that error is not wrapped.
- The returned world is world-postgres's own, whose `start()` first reads `max_connections` and the connections in use, and refuses with `WorldBootError` when the free ones are below `connectionBudget` of the process's pools. This is a predicting check, kept on purpose: the trial (open connections until the database refuses one) would take connections from running processes.
- The world's pool is the world's alone, sized for Graphile Worker. The adapters (mirror, marks, team, schedules) take a second host pool, and `connectionBudget(worldPool, ...others)` counts both. Sharing one pool would break Graphile's sizing rule while the mirror holds connections.
- The plan's two error classes, `DeploymentIdError` and `ConnectionBudgetError`, are one class: every refusal is fixed in the deployment's configuration, so the caller's next step does not differ. `detail` is a discriminated union, so a refusal carries only its own fields.

## Enforcement

Step 1's integration test, on two `eve start` processes and a Postgres test container: one session takes turns from both (a port of probe step 1); the measured connections per process equal `pool.max + 2`; boot fails on `latest`, on an empty id, on an undersized pool, on each banned variable and on a database with too few free connections. The step 1 test re-measures `pool.max + 2` on every world-postgres bump (ADR 0003).

## Alternatives

- The plan's `queueConcurrency <= pool.options.max - 1`, from a Graphile warning in the probe: eve's docs give `max >= concurrency + 2`, which is stricter, so the docs win.
- Let `WORKFLOW_POSTGRES_DATA_RETENTION_DAYS` be set at or above the mirror's outage budget (the plan's §3 check): the owner chose forever, so any value is refused.
- Validate every deployment id ourselves: copies world-postgres's rule, whose length bound depends on the job prefix. We refuse only what world-postgres accepts and eve refuses.
- Read the pool from `DATABASE_URL` inside this package: breaks "host Pool only".

## Consequences

- An eve upgrade is a new deployment id, and the old build's workers run until the documented retire query counts 0 active runs. The count includes open sessions' first runs, which last up to `sessionTimeoutMs` (30 idle days by default) after a handoff, so old builds can drain for a month. A retire script exits non-zero while the count is above 0.
- A killed `eve start` server takes its parent down and nothing restarts it (probe-core): each deploy manifest sets a restart policy. That is the host's, not this package's.
