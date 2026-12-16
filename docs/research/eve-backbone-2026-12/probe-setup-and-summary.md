# eve backbone probe (backlog #7360)

Probe folder: `/tmp/claude-1001/-Users-ezzabuzaid-Desktop-January-deepagents/c732bd71-ad86-4a92-8a55-d94047b23abe/scratchpad/eve-probe` (call it `$P`).

## Step 1: setup (eve 1.16.0)

Date 2026-12-16. Node v26.14.0. Result: **PASS** — two `eve start` processes from one build share one session through a Postgres world built on a host-owned `pg.Pool`, with an offline AI SDK mock model.

### Versions (installed, `npm ls`)

| package                  | version                   | note                                                     |
| ------------------------ | ------------------------- | -------------------------------------------------------- |
| eve                      | 1.16.0 (exact)            | bundles `@workflow/core` 5.10.1, `@workflow/world` 5.4.5 |
| @workflow/world-postgres | **5.6.3** (exact)         | 5.8.0 refused at start, see Refusal 3                    |
| ai                       | 7.1.7                     | `MockLanguageModelV4` from `ai/test`                     |
| pg                       | 8.23.1                    | host pool                                                |
| postgres                 | 17 (docker `postgres:17`) | container `eve-probe-pg`, `127.0.0.1:55439->5432`        |

### Files

`$P/package.json` deps: `eve 1.16.0`, `@workflow/world-postgres 5.6.3`, `ai ^7.1.7`, `pg ^8.23.1`, `probe-world file:probe-world`; `"type":"module"`, `engines.node 26.x`.

`$P/agent/agent.ts`

```ts
import { defineAgent } from 'eve';

import { mockModel } from './mock-model.ts';

export default defineAgent({
  model: mockModel,
  modelContextWindowTokens: 64_000,
  experimental: {
    workflow: {
      world: 'probe-world',
    },
  },
});
```

`$P/agent/mock-model.ts` — `new MockLanguageModelV4({ provider: "probe", modelId: "probe-mock", doStream })`; `doStream` returns `convertArrayToReadableStream([stream-start, text-start t1, text-delta "probe-reply #<n> from pid <pid> port <PORT>", text-end, finish{stop, usage}])`. The reply names the process whose worker ran the model step.

`$P/agent/channels/eve.ts`

```ts
import { httpBasic } from 'eve/channels/auth';
import { eveChannel } from 'eve/channels/eve';

export default eveChannel({
  auth: [
    httpBasic({
      username: 'probe',
      password: process.env.PROBE_BASIC_PASSWORD ?? '',
    }),
  ],
});
```

Both processes authenticate the same principal (`{id:"probe",type:"user"}`), so both see the session as a member.

`$P/agent/instructions.md` — one line.

`$P/probe-world/` (local package, `npm install ./probe-world` → symlink `node_modules/probe-world`):

```js
// probe-world/index.js
import { createWorld as createPostgresWorld } from '@workflow/world-postgres';
import pg from 'pg';

export const pool = new pg.Pool({
  connectionString: process.env.PROBE_PG_URL,
  max: 20,
  application_name: `eve-probe-${process.env.PORT ?? 'x'}`,
});

export function createWorld() {
  console.log(
    `[probe-world] createWorld on host pg.Pool pid=${process.pid} deploymentId=${process.env.WORKFLOW_POSTGRES_DEPLOYMENT_ID}`,
  );
  return createPostgresWorld({
    pool,
    deploymentId: process.env.WORKFLOW_POSTGRES_DEPLOYMENT_ID,
  });
}
export default createWorld;
```

`probe-world/package.json`: `name probe-world`, `type module`, `exports "." -> ./index.js`, peerDeps `pg`, `@workflow/world-postgres`.

`$P/env.sh`

```sh
export PROBE_PG_URL=postgres://world:world@127.0.0.1:55439/world
export WORKFLOW_POSTGRES_URL=$PROBE_PG_URL   # only for the bootstrap CLI
export WORKFLOW_POSTGRES_DEPLOYMENT_ID=eve-probe-1
export WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS=30
export PROBE_BASIC_PASSWORD=probe-secret
```

`$P/start.sh` starts A (`PORT=4101 eve start --host 127.0.0.1 --port 4101`) and B (`PORT=4102 ... --port 4102 --no-schedules`) under `setsid nohup`, logs to `$P/logs/{a,b}.log`, PIDs to `$P/logs/pids`. `$P/stop.sh` kills those two process groups.

### Commands, in order

```sh
cd $P && npm init -y && npm pkg set type=module
npm install eve@1.16.0 @workflow/world-postgres@5.8.0 ai@latest pg@latest   # later: --save-exact @workflow/world-postgres@5.6.3
docker run -d --name eve-probe-pg -e POSTGRES_USER=world -e POSTGRES_PASSWORD=world -e POSTGRES_DB=world -p 127.0.0.1:55439:5432 postgres:17
source env.sh && npx --package @workflow/world-postgres bootstrap   # 5.6.3: 37 migrations + graphile-worker schema
npx eve build            # also builds Docker sandbox template image eve-sandbox-template:6c9f…(569MB)
./start.sh
```

### Refusals and how I got past them

1. **Mock model without catalog metadata** — `eve build`: `Cannot compile agent compaction because the primary compaction trigger model "probe/probe-mock" does not have known AI Gateway context window metadata.` Fix: `modelContextWindowTokens: 64_000` in `defineAgent` (documented in agent-config.md for local/Ollama models). The AI SDK mock instance is otherwise accepted. (Alternative documented offline route: `mockModel` from `eve/evals`, 1M-token window.)
2. **Local module path as world** — `world: "./probe-world.ts"` → `eve build` fails:
   `[UNRESOLVED_IMPORT] Could not resolve './probe-world.ts' in .eve/builds/<id>/host/compiled-artifacts-workflow-world.mjs`.
   Cause (eve source `dist/src/hosts/workflow/runtime/world-target.js`): `resolveWorkflowWorldImport` maps `local`/`vercel` to packages and passes any other string verbatim as an `import` specifier inside a generated file under `.eve/builds/<id>/host/`, so a relative path resolves against that generated dir. Fix: make the world module a local package (`file:` dep `probe-world`) and select `world: "probe-world"`. No fallback to the plain package was needed. (An absolute path was not tried.)
3. **world-postgres 5.8.0 vs eve 1.16.0** — both `eve start` processes exit at boot:
   `WorkflowRuntimeError: This Workflow runtime supports Worlds with spec version 6 through 10, but the configured World declares spec version 11.` (The probe-world log line printed first, so the host-pool module itself loaded fine.) The 1.16 docs only say "eve 1.14 works with 5.6.3; 5.7.0 declares spec 11". Fix: `@workflow/world-postgres@5.6.3` exact (same `@workflow/world` 5.4.5 eve pins), drop schemas `workflow`, `graphile_worker`, `workflow_drizzle`, bootstrap again with 5.6.3. Note: dropping only `workflow` + `graphile_worker` made bootstrap report "No migrations to apply" because the drizzle journal lives in schema `workflow_drizzle`.
4. Port 55432 was taken on the host; container bound to 55439 instead.

### World on a host pool: works

- Both logs: `[probe-world] createWorld on host pg.Pool pid=… deploymentId=eve-probe-1`.
- Graphile Worker warns `maxPoolSize (20) smaller than concurrency (50)` — 20 is our pool's `max`, not world-postgres's default 10, so the worker runs on the host pool.
- `pg_stat_activity` grouped by our `application_name`: 22 connections per process = 20 pooled (19 worker fetch + graphile `LISTEN "jobs:insert"`) + 2 dedicated LISTEN clients (`workflow_event_chunk`, `workflow_run_events`). world-postgres opens those 2 with `new Client(cloneClientConfig(pool.options, …))` (`dist/streamer.js:125`, `dist/invocation-notifications.js:57` for the invocations one), i.e. outside the pool's `max`, copying the host pool's config. Budget per process = pool max + ~2-3.
- The world never ends the host pool; connections dropped when the processes exited (~5-12 s after SIGTERM, graceful shutdown).

### Point 6 evidence (PASS)

Health: both `GET /eve/v1/health` → `{"ok":true,"status":"ready","workflowId":"workflow//eve//workflowEntry"}`. Unauthenticated `POST /eve/v1/session` → `401`.

```sh
AUTH=probe:probe-secret
curl -u $AUTH -X POST 127.0.0.1:4101/eve/v1/session -H 'content-type: application/json' -d '{"message":"hello from A"}'
# {"ok":true,"sessionId":"wrun_01M9ZCDWNQF7NJAYJ5NQ0Y1RSF","deliveryId":"f6097d5c-…"}
curl -u $AUTH -X POST 127.0.0.1:4102/eve/v1/session/wrun_01M9ZCDWNQF7NJAYJ5NQ0Y1RSF -H 'content-type: application/json' -d '{"message":"hello from B"}'
# {"ok":true,"sessionId":"wrun_01M9ZCDWNQF7NJAYJ5NQ0Y1RSF","deliveryId":"c72c3ca1-…"}
curl -u $AUTH "127.0.0.1:4102/eve/v1/session/wrun_01M9ZCDWNQF7NJAYJ5NQ0Y1RSF/stream?startIndex=0"   # 17 NDJSON lines
```

Facts in B's stream (saved `$P/logs/stream-b-follow.ndjson`, `stream-b-full.ndjson` with `follow=false` → `x-eve-stream-tail-index: 15`):

```
session.started   eveVersion 1.16.0
delivery.admitted f6097d5c… principal probe/user          (message "hello from A", sent to A)
turn.started      turn_0
content.completed "probe-reply #1 from pid 2937496 port 4102"
turn.settled      turn_0 completed
delivery.admitted c72c3ca1… principal probe/user          (message "hello from B", sent to B)
turn.started      turn_1 follows turn_0
content.completed "probe-reply #1 from pid 2937497 port 4101"
turn.settled      turn_1 completed
```

Pids: A's server = 2937497 (port 4101), B's server = 2937496 (port 4102). **The turn sent to A ran its model step in B's worker, and the turn sent to B ran in A's worker**: the Graphile queue on the shared Postgres hands steps to either process. One session id, one stream, both turns, readable from B.

`workflow.workflow_runs`: `wrun_01M9ZCDWNQF7NJAYJ5NQ0Y1RSF` (the session) and `wrun_01M9ZCDWW2F4Z9VGNE1Q5CCYXE` (created 0.2 s later, not identified yet — likely eve's session timeout timer), both `running`, `deployment_id eve-probe-1`, `job_prefix workflow_eve-probe-1_`.

### Leftovers

- Container `eve-probe-pg` running (kept on purpose). Session `wrun_01M9ZCDWNQF7NJAYJ5NQ0Y1RSF` still open in it.
- Docker image `eve-sandbox-template:6c9f3960c67f5d52b238269a-724da22a69e64c6fc6f2` (569 MB) from `eve build`; no container.
- eve processes stopped (PIDs below).

### How to restart the setup

```sh
P=/tmp/claude-1001/-Users-ezzabuzaid-Desktop-January-deepagents/c732bd71-ad86-4a92-8a55-d94047b23abe/scratchpad/eve-probe
docker start eve-probe-pg                                  # if stopped
until docker exec eve-probe-pg pg_isready -U world -d world; do sleep 1; done
cd $P && source env.sh
# only after changing agent/ or probe-world/: npx eve build
./start.sh                                                 # A :4101 (schedules), B :4102 (--no-schedules); PIDs in logs/pids
curl -s 127.0.0.1:4101/eve/v1/health; curl -s 127.0.0.1:4102/eve/v1/health
# auth: curl -u probe:probe-secret …
./stop.sh                                                  # kills both process groups
```

Fresh DB if needed: `docker exec eve-probe-pg psql -U world -d world -c 'DROP SCHEMA workflow CASCADE; DROP SCHEMA graphile_worker CASCADE; DROP SCHEMA workflow_drizzle CASCADE;'` then `npx --package @workflow/world-postgres bootstrap`.

## Results of the gap probes (2026-12-16, eve 1.16.0, all probed live on 2 processes + Postgres world on a host pool)

| Gap                             | Verdict                                                                                                                                                                                                                                                                                                                                                                                 | Detail file                  |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| Session owner / access          | eve-native since 1.10: routes serve only members (fixed at creation, child tree inherits); `eveChannel({ sessionAccess })` widens per request. Server APIs (sessions.attach/end, attachSession) skip membership.                                                                                                                                                                        | eve-backbone-probe-owner.md  |
| Regenerate last reply           | Not native (eve's AI SDK bridge returns 400 on regenerate-message). Layer route that works: mark + custom `experimental.compaction` that drops the last reply, same session (keeps id, tool parts, state, sandbox, approvals). Stream stays append-only: our loader hides the replaced turn. Fork route loses id/state/sandbox/approvals.                                               | eve-backbone-probe-regen.md  |
| History + events feed           | Layer-owned: registry + mirror following streams by cursor, 0 missing/0 dup after SIGKILL. REQUIRES `experimental.workflow.retention: "default"` on root AND every subagent, else ended private sessions return 410 and unmirrored events are lost. Title/archive/delete/list/feed exist only in our layer; eve cannot delete stored data on demand.                                    | eve-backbone-probe-mirror.md |
| Codex team (queue-only answers) | Not native: tasks hold the parent turn open (no compute held; one extra model call per batch); other routes start turns. Layer emulation works (~90 lines: detached root sessions, hook → inbox table, defineDynamic drain, hook-based wait_agent) but children lose declared-subagent profile, only roots spawn, we own list/cancel/cap/lineage; 2 races open; not run on 2 processes. | eve-backbone-probe-team.md   |
| Durable core                    | Pass: crash resume without rerunning finished steps (interrupted tool marked abandoned, never auto-rerun; recovery = stale-lock window, default 300 s), approvals parked with no compute and answered via the other process, cross-process cancel ~2 s, end-during-turn leaves nothing armed (#7345 class), idempotency key → one turn. ~22 Postgres connections per process.           | eve-backbone-probe-core.md   |

Version coupling: world-postgres must match eve's @workflow/world spec (5.6.3 with eve 1.16.0; 5.8.0 refused). All probe containers, databases, folders and the sandbox template image were removed after the run.
