# eve backbone probe — gap: owned history + events feed that cannot miss events (#7360)

Date 2026-12-16. eve 1.16.0, @workflow/world-postgres 5.6.3, Node 26.14. Base: Step 1 setup (`eve-backbone-probe.md`), copied to `eve-probe-mirror`, own DB `probe_mirror` (world schemas + `layer` schema), deployment id `eve-probe-mirror`, A :4121 (schedules), B :4122 (`--no-schedules`). Mock model only, no paid calls.

## Verdict

**Yes, the layer can own history and the cross-session feed reliably on eve, but only with `experimental.workflow.retention: "default"` on the root agent AND on every subagent.** With that, eve's stored stream is a durable, replayable, position-keyed log, and a mirror that follows it from a stored cursor (one Postgres transaction per stream line: events + feed rows + cursor) lost zero and duplicated zero events across SIGKILLs mid-turn, a cursor rewind to 0, and an outage that spanned a whole session lifetime (start → subagents → end). With eve's default (derived) retention, a private session's stream is deleted the moment the session ends (`410 session_expired`), so any mirror outage that overlaps a session end loses that session's tail forever — proven.

Cost of owning it:

- A `layer.sessions` registry is the only session list (eve has no list, title, archive or delete route; 1.16 docs confirm). The layer must create every root session itself (create empty → register → send) and learns child sessions only from the parent's `child.opened`.
- A mirror worker holding one live stream per open session (sessions stay open 30 idle days by default), or a wake signal + bounded catch-up reads (no-op bounded read measured at 2.5–6 ms).
- Retention `"default"` is marked experimental, "no compatibility promise", and must be set per agent (root + each subagent). Then the World keeps data forever unless `WORKFLOW_POSTGRES_DATA_RETENTION_DAYS` is set; that value becomes the maximum mirror outage the layer can survive.
- Title/archive/delete are layer-only metadata. "Delete" can only hide/delete our copy and `end` the eve session; eve has no deletion API for a session's stored data ("What eve can't delete").
- The global feed needs a gap-safe read cursor (bigserial ids commit out of order across concurrent transactions) — reasoned, not probed.

## eve 1.16 facts vs the 1.9 assumptions (read, `node_modules/eve/docs`)

| 1.9 assumption                                | 1.16                                                                                                                                                                                                                                                                                                                                             | proof                                    |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------- |
| no session list                               | still none. Routes: health, info, session create/send/cancel/compact/clear/end/reset, stubs, stream, descendants/stream, subagent proxy stream, connection callbacks, workflow webhook                                                                                                                                                           | read `channels/eve.mdx` route table      |
| no cross-session feed                         | still none                                                                                                                                                                                                                                                                                                                                       | read (route table)                       |
| hooks at-most-once, never retried             | still: "eve doesn't retry a failed hook"; "After an interruption, eve doesn't run hooks again for events it already published. Some handlers for an event may have run and others not, so effects are not exactly-once" (`guides/hooks.md:151,206`). Hooks run after the line is written; the docs' own ingestion example keys on `ctx.position` | read                                     |
| private run data deleted at end (retention 0) | still the derived default: "Private and unknown-audience sessions outside development request 0". New: `experimental.workflow.retention: 0                                                                                                                                                                                                       | "default"` override, per agent           | read + **probed** (`$retention: "0"` in `workflow_runs.attributes`, 410 after end) |
| — new                                         | `meta.position {line,index}` on every event (progress records count as lines), "(sessionId, line, index) is the key for ingesting a stream without duplicating rows"; `startIndex`, `follow=false`, `x-eve-stream-tail-index`; `sessions.attach(id).stream()` in-process via `eve/server`; `eve/client` `Client` with reconnect/lease handling   | read + **probed**                        |
| — new                                         | Postgres world sweeps: `WORKFLOW_POSTGRES_DATA_RETENTION_DAYS`, `WORKFLOW_POSTGRES_METADATA_RETENTION_DAYS` (off by default = keep forever), sweep every 5 min                                                                                                                                                                                   | read (`self-hosted-operations.md`)       |
| — new                                         | eve stores an auto title (`$eve.title` = first message text) in run attributes; no route reads or sets it                                                                                                                                                                                                                                        | **probed** (attributes), read (no route) |

Wire format (probed): raw NDJSON lines are `{at,facts:[…]}`, `{progress:{…}}` or transport `{"$eve":"heartbeat"|"stream.lease-ended"|"stream.ended"}`; the raw line carries no position — `eve/client` adds `meta.position` / `meta.endOfLine`. The mirror uses `eve/client`.

## Setup changes in the copy

- `env.sh`: `PROBE_PG_URL=…/probe_mirror`, `WORKFLOW_POSTGRES_DEPLOYMENT_ID=eve-probe-mirror`, `PROBE_PG_POOL_MAX=6`; `probe-world/index.js` pool `max: Number(process.env.PROBE_PG_POOL_MAX ?? 20)`, app name `eve-mirror-<port>`. Reason: the shared container hit `FATAL: sorry, too many clients already` (max_connections 100; parallel probes at 20+2 per process). At max 6: 7 connections per eve process.
- `start.sh`: ports 4121/4122.
- `docker exec eve-probe-pg psql -U world -d world -c 'CREATE DATABASE probe_mirror'`; `npx --package @workflow/world-postgres bootstrap` (37 migrations).
- Mock model: "slow" → 40 text deltas 150 ms apart (~6.6 s turn); "delegate" → tool call to `helper` subagent; otherwise one reply. Subagent `agent/subagents/helper/agent.ts` uses the same mock.

```ts
// agent/mock-model.ts (core)
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

// if last msg is user && text includes "delegate" && tools has "helper":
//   chunks: stream-start, {type:"tool-call", toolCallId, toolName:"helper", input: JSON.stringify({message:"child task: say hi"})}, finish(tool-calls)
// else: text-start, N text-deltas (chunkDelayInMs 150 if "slow"), text-end, finish(stop)
```

## Layer schema (`layer` in probe_mirror)

```sql
CREATE SCHEMA IF NOT EXISTS layer;
CREATE TABLE IF NOT EXISTS layer.sessions (
  session_id text PRIMARY KEY,
  owner text NOT NULL,
  parent_session_id text REFERENCES layer.sessions(session_id),
  title text,
  archived boolean NOT NULL DEFAULT false,
  deleted_at timestamptz,
  cursor integer NOT NULL DEFAULT 0,          -- next stream line to read
  status text NOT NULL DEFAULT 'idle',        -- idle | running | ended
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS layer.events (
  session_id text NOT NULL REFERENCES layer.sessions(session_id),
  line integer NOT NULL,
  idx integer NOT NULL,
  type text NOT NULL,
  data jsonb,
  scope jsonb,
  at timestamptz,
  PRIMARY KEY (session_id, line, idx)
);
-- cross-session feed for GET /events: one global, gap-free-by-commit order
CREATE TABLE IF NOT EXISTS layer.feed (
  id bigserial PRIMARY KEY,
  owner text NOT NULL,
  session_id text NOT NULL,
  type text NOT NULL,
  data jsonb,
  line integer NOT NULL,
  idx integer NOT NULL,
  UNIQUE (session_id, line, idx)
);
```

## Mirror worker (`scripts/mirror.ts`)

```ts
import { Client } from "eve/client";
import pg from "pg";
export const pool = new pg.Pool({ connectionString: "postgres://world:world@127.0.0.1:55439/probe_mirror", max: 10, application_name: "mirror-layer" });
export const client = (port = 4121) =>
  new Client({ baseUrl: `http://127.0.0.1:${port}`, auth: { basic: { username: "probe", password: "probe-secret" } } });

// Mirror worker: follows every open registered session's eve stream from its stored
// cursor and writes each event once into layer.events (+ layer.feed), in one
// transaction per stream line, together with the cursor advance.
import { pool, client } from "./lib.ts";

const FEED_TYPES = new Set(["session.started", "turn.started", "turn.settled", "content.completed", "session.ended", "child.opened", "turn.paused"]);
const following = new Map<string, AbortController>();
const port = Number(process.env.MIRROR_EVE_PORT ?? 4121);
const c = client(port);
let linesWritten = 0;

async function commitLine(sessionId: string, line: number, events: any[]) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const { rows: [s] } = await db.query("SELECT owner FROM layer.sessions WHERE session_id=$1 FOR UPDATE", [sessionId]);
    for (const e of events) {
      const { position } = e.meta;
      const ins = await db.query(
        `INSERT INTO layer.events(session_id,line,idx,type,data,scope,at) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT DO NOTHING RETURNING 1`,
        [sessionId, position.line, position.index, e.type, e.data ?? null, e.scope ?? null, e.meta.at ?? null],
      );
      if (ins.rowCount === 0) continue; // duplicate after a restart: already mirrored
      if (FEED_TYPES.has(e.type)) {
        await db.query(`INSERT INTO layer.feed(owner,session_id,type,data,line,idx) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
          [s.owner, sessionId, e.type, e.data ?? null, position.line, position.index]);
      }
      if (e.type === "child.opened") {
        // the layer learns of a child session from its parent's stream
        await db.query(`INSERT INTO layer.sessions(session_id, owner, parent_session_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
          [e.data.sessionId, s.owner, sessionId]);
      }
      const status = e.type === "turn.started" ? "running" : e.type === "turn.settled" ? "idle" : e.type === "session.ended" ? "ended" : null;
      if (status) await db.query(`UPDATE layer.sessions SET status=$2, updated_at=now() WHERE session_id=$1`, [sessionId, status]);
    }
    await db.query(`UPDATE layer.sessions SET cursor=GREATEST(cursor,$2), updated_at=now() WHERE session_id=$1`, [sessionId, line + 1]);
    await db.query("COMMIT");
    linesWritten++;
  } catch (err) {
    await db.query("ROLLBACK");
    throw err;
  } finally {
    db.release();
  }
}

async function follow(sessionId: string, cursor: number) {
  const ac = new AbortController();
  following.set(sessionId, ac);
  console.log(`[mirror ${process.pid}] follow ${sessionId} from line ${cursor}`);
  try {
    const session = c.sessions.attach(sessionId, { streamIndex: cursor });
    let buf: any[] = [];
    for await (const e of session.stream({ startIndex: cursor, signal: ac.signal })) {
      buf.push(e);
      if (e.meta?.endOfLine === false) continue;
      await commitLine(sessionId, e.meta.position.line, buf);
      buf = [];
    }
    console.log(`[mirror ${process.pid}] stream ended ${sessionId}`);
    await pool.query(`UPDATE layer.sessions SET status='ended' WHERE session_id=$1`, [sessionId]);
  } catch (err: any) {
    if (!ac.signal.aborted) console.error(`[mirror] ${sessionId} failed: ${err?.status ?? ""} ${err?.code ?? ""} ${err?.message}`);
  } finally {
    following.delete(sessionId);
  }
}

async function tick() {
  const { rows } = await pool.query(`SELECT session_id, cursor FROM layer.sessions WHERE status <> 'ended' AND deleted_at IS NULL`);
  for (const r of rows) if (!following.has(r.session_id)) void follow(r.session_id, r.cursor);
}
console.log(`[mirror ${process.pid}] start, eve port ${port}`);
setInterval(() => void tick().catch((e) => console.error(e)), 500);
void tick();
setInterval(() => console.log(`[mirror ${process.pid}] lines committed ${linesWritten}`), 2000);
```

## Layer API + verifier (`scripts/layer.ts`)

```ts
// Our layer's session API: create (empty session -> register -> first message), send, verify.
import { client, pool } from './lib.ts';

const [cmd, ...args] = process.argv.slice(2);
if (cmd === 'create') {
  const [owner, port, message] = args;
  const c = client(Number(port));
  const { session } = await c.sessions.create(); // empty: an orphan here is harmless
  await pool.query(
    'INSERT INTO layer.sessions(session_id, owner) VALUES ($1,$2)',
    [session.id, owner],
  );
  if (message) await session.send(message);
  console.log(session.id);
} else if (cmd === 'send') {
  const [sid, port, message] = args;
  await client(Number(port)).sessions.attach(sid).send(message);
  console.log('sent', sid);
} else if (cmd === 'verify') {
  // Fresh full read (startIndex=0, follow=false) vs the mirror.
  for (const sid of args) {
    const truth: string[] = [];
    for await (const e of client(4122)
      .sessions.attach(sid)
      .stream({ startIndex: 0, follow: false }))
      truth.push(`${e.meta.position.line}:${e.meta.position.index}:${e.type}`);
    const { rows } = await pool.query(
      'SELECT line, idx, type FROM layer.events WHERE session_id=$1 ORDER BY line, idx',
      [sid],
    );
    const mirrored = rows.map((r) => `${r.line}:${r.idx}:${r.type}`);
    const dupes = (
      await pool.query(
        'SELECT count(*) - count(DISTINCT (line,idx)) AS d FROM layer.events WHERE session_id=$1',
        [sid],
      )
    ).rows[0].d;
    const missing = truth.filter((k) => !mirrored.includes(k));
    const extra = mirrored.filter((k) => !truth.includes(k));
    console.log(
      JSON.stringify({
        sid,
        truth: truth.length,
        mirrored: mirrored.length,
        missing,
        extra,
        dupes: Number(dupes),
        sameOrder: JSON.stringify(truth) === JSON.stringify(mirrored),
      }),
    );
  }
}
await pool.end();
```

## Point 2 — SIGKILL mid-turn, restart, compare with a fresh full read: PASS (probed)

Sessions S1 `wrun_01M9ZD8TZR2N2NJ4FVJ5SP1A6Y` (owner alice) and S2 `wrun_01M9ZDD8B0XH67W2R5CBD65X5N` (bob), turns sent alternately to A and B. Mirror lag during a slow turn: cursor advanced every ≤0.37 s sample (192 → 240 over 6.5 s), i.e. live.

Kill run (both sessions mid slow turn, one sent to A, one to B):

```
--- before kill (base 240/96)
S2|113|running
S1|257|running
SIGKILL 3789325 15:34:07.757
--- after 3s dead          (eve keeps writing; cursors frozen)
S2|113|running
S1|257|running
mirror4: follow S2 from line 113 / follow S1 from line 257
--- settled: S2|144|idle  S1|288|idle
{"sid":"S1","truth":307,"mirrored":307,"missing":[],"extra":[],"dupes":0,"sameOrder":true}
{"sid":"S2","truth":154,"mirrored":154,"missing":[],"extra":[],"dupes":0,"sameOrder":true}
```

`truth` = fresh `stream({startIndex:0, follow:false})` through B; compared by `line:index:type`, order included. An earlier kill (after turns ended) and a restart also passed.

Duplicate path: `UPDATE layer.sessions SET cursor=0` for S2, restart mirror → it re-read 144 lines, `ON CONFLICT DO NOTHING` dropped all; verify again 154/154, dupes 0; `layer.feed` 29 rows / 29 distinct before and after (feed rows are written only when the event insert returned a row).

Why it holds: eve's stream lines are immutable and positioned; the mirror commits a whole line (all `facts` of one state change; it waits for `meta.endOfLine`) plus the cursor advance in one transaction, so a kill loses at most an uncommitted line, which the restart re-reads.

## Point 3 — how the layer learns of sessions (probed)

(a) Root sessions: only because the layer creates them. Order used: `client.sessions.create()` (empty) → `INSERT layer.sessions` → `session.send(message)`. A crash between create and insert leaves an empty eve session nobody lists (harmless; my own `create()` call in a peek script left exactly such an orphan `wrun_01M9ZD6CKPQH455CJZQH8DS4YD`, visible only in `workflow.workflow_runs`). Sending first and registering second could leave a live, unlisted conversation.

(b) Children: the mock parent called `helper` twice (S3 `wrun_01M9ZDN79QSYZ6CQE2S0XQHV00`, carol). Parent stream: `call.requested` (line 4) → `task.started` (6) → … → `child.opened {name:"helper", sessionId, stream:"/eve/v1/session/<child>/stream"}` at line 17 and 24, _after_ the child had already run and settled (child lines at 12:36:26.18, parent child.opened at 12:36:26.247/.295). The mirror inserted each child into `layer.sessions` (owner inherited, `parent_session_id` set) in the same transaction and followed `GET /eve/v1/session/<child>/stream` from 0 with the root's credentials: 12/12 events each, 0 missing, 0 dupes. So discovery lags the child's work; it is safe only while the child's stream is retained (see point 4).

## Point 4 — retention (probed)

Default (derived) retention, `eve start`, httpBasic principal: every session and subagent run got `attributes.$retention = "0"`. Session timeout and workflow-tool runs had none.

```
POST /eve/v1/session/<S2>/end → {"ok":true,…}
workflow_runs: S2 completed, expired_at = completed_at (12:37:14.198); children of S3 expired at 12:37:14.164
GET …/<S2>/stream?startIndex=0&follow=false → HTTP 410 {"code":"session_expired","error":"Session history is no longer available."}
```

The live mirror had already committed the final line (`144: delivery.admitted, delivery.settled, session.ended`), so the copy survived.

Loss proof: SIGKILL mirror; send turn 7 to S1; end S1; restart mirror → `follow S1 from line 288` → `410 session_expired` on every retry. Turn 7 and `session.ended` are gone for good; the layer still shows S1 `idle` at cursor 288.

`retention: "default"` on the root only (rebuild): root session S4 had no `$retention` attribute and stayed readable after end (`200`, tail 33), but both helper subagent sessions still carried `$retention "0"` and returned `410` after the parent ended (children end with the parent: completed 12:38:21.93, parent `session.ended` 12:38:22.23). Docs: "Retention applies per agent."

`retention: "default"` on root **and** `helper` (rebuild): S5 `wrun_01M9ZDSJ9AW115WSW93M64KS3Y` (erin) ran a delegating turn and was ended **with the mirror down the whole time**; then the mirror started:

```
erin root  cursor 33 ended; 2 children registered from child.opened, cursor 9 ended
{"sid":"S5","truth":51,"mirrored":51,"missing":[],"extra":[],"dupes":0,"sameOrder":true}
{"sid":"child1","truth":15,"mirrored":15,…,"dupes":0}
{"sid":"child2","truth":15,"mirrored":15,…,"dupes":0}
```

What the layer must do so history outlives the run: set `experimental.workflow.retention: "default"` in the root `agent.ts` and in every subagent's `agent.ts` (enforce with a check), and size `WORKFLOW_POSTGRES_DATA_RETENTION_DAYS` (if set at all) above the longest tolerable mirror outage. With retention 0 the guarantee degrades to "no loss unless the mirror is down when a session ends" — not "cannot miss".

## Point 5 — archive / title / delete (read + probed)

- **Title**: eve writes `$eve.title` (first message text, e.g. "hello slow one") into `workflow_runs.attributes`; no route reads or sets it. Layer-only (`layer.sessions.title`), or seeded from the first `delivery.consumed` text.
- **Archive / unarchive**: nothing in eve. Layer-only flag. Archive must not end the eve session if the user can return to it.
- **Delete**: eve has no deletion API ("No call deletes a session's stored data on demand, or every session that belongs to one person", `data-storage-and-residency.md`). Layer delete = `POST /eve/v1/session/:id/end` (retires it, stops sandbox, cancels its timeout run) + delete our rows. The world keeps run/event metadata (with `$eve.title` content) for its default period, and with retention `"default"` keeps payloads too until `WORKFLOW_POSTGRES_*_RETENTION_DAYS` sweeps them; a real erase needs those settings or our own SQL against the world schema.
- **`/history` (per-user list)**: layer-only (`layer.sessions` by owner). **`GET /events`**: layer-only (`layer.feed`).

## Costs and open points

- Mirror topology: one follow stream per open session (open = up to 30 idle days by default). Alternative measured cheaply: a bounded catch-up read at the tail costs 2.5–6 ms (10 samples, ended session). Design option: a `"*"` hook as an at-most-once wake signal (NOTIFY) plus bounded reads from the cursor, and a periodic sweep over all open sessions as the backstop. Not built.
- Multi-host: the mirror is idempotent (ON CONFLICT + `GREATEST(cursor)`), so two workers on one session are safe, only wasteful; leases would be an efficiency choice. Not probed with two workers.
- Feed cursor: `layer.feed.id` is a bigserial; concurrent transactions can commit id 11 before id 10, so a reader paging `id > last` can skip a row. Needs a commit-ordered read (e.g. only read below `pg_snapshot_xmin`, or a single-writer sequence). Reasoned from Postgres semantics, not probed.
- `node scripts/layer.ts send` processes stayed alive ~10 s after `send()` resolved (likely client keep-alive); not investigated.
- Connection budget: world-postgres uses the host pool plus 2 dedicated LISTEN clients per process; the shared container ran out of connections with five parallel probes at pool max 20.

## Cleanup

Stopped by PID: eve groups 3530216/3530220, 3646817/3646820, 3956886/3956889, 3976500/3976503; mirrors 3724969, 3757335, 3789325, 3835474, 3923061, 3947790, 3956989, 3989088. Database `probe_mirror` dropped; copy folder `eve-probe-mirror` deleted; container `eve-probe-pg` left running; base `eve-probe` untouched.
