# eve backbone probe: session owner and per-session access (#7360)

Date 2026-12-16. eve 1.16.0, @workflow/world-postgres 5.6.3, Node 26.14.0, two `eve start` processes
(A :4131 with schedules, B :4132 `--no-schedules`) on one Postgres world (db `probe_owner`,
deployment id `eve-probe-owner`, container `eve-probe-pg`). Mock model, no paid calls. Copy of the
Step 1 base (`scratchpad/eve-probe` → `eve-probe-owner`), since deleted.

## Verdict

**Native seam. No proxy needed.** Since eve 1.10 (#7345, upgrade note in `docs/guides/upgrade/index.md:125`)
every `/eve/v1/session/:sessionId/*` route serves only the session's **members**, recorded at creation.
In 1.16 the default (no option) already matches our runtime's "stored owner is authoritative, a
mismatched user is rejected before execute / observe / cancel / mail / approval"
(`packages/agent/src/DESIGN.md:647-653`). `eveChannel({ sessionAccess })` is the native hook to
**widen** access (teammates, shares); it is called only for non-members, on every request, on whichever
process serves it, and records nothing.

The 1.9 sentence the brief quotes is **stale but still shipped** in 1.16:
`docs/guides/_parts/auth-and-route-protection/forwarded-identity-and-tool-auth.md:87` ("Route auth
doesn't check who may use a session, and eve adds no per-session access list") contradicts
`docs/channels/eve.mdx` "Session access" and `docs/guides/auth-and-route-protection.md:29`. The
source (`dist/src/eve-channel/session-access.js`) and the probe follow eve.mdx.

What it covers (probed): stream, descendants stream, stubs, prepare, send, answer approval, cancel,
compact, clear, end, reset — on both processes. Plus a second, independent layer: an approval's
default response policy refuses an answer from anyone but the requester, even an admitted non-member.

What it misses / differs from ours:

1. **Server-side APIs bypass membership** (proven): `sessions.attach/end` from `eve/server` and
   `attachSession` in custom channel routes take any session id with no auth. Documented
   (`dist/src/server/index.d.ts`: "operates on any session ID without channel auth"). A host must not
   pass a request-supplied id to them without its own owner check.
2. **Members are fixed at creation** (doc + source; not probed by mutation): run attribute
   `$eve.session_readers` = owner keys of `auth`, `audienceAuth`, `initiatorAuth`
   (`dist/src/execution/session-members.js`). `sessionAccess` can only add, never revoke a member,
   and there is no ownership-transfer API.
3. **Operators bypass**: `localDev()` callers on a dev server and the deployment's own `vercelOidc()`
   `runtime` principal use every session (`isSessionOperator`). Callers sharing one principal share
   sessions (every anonymous caller under `none()`, teammates' dev/CLI `service` tokens under default
   `vercelOidc()`).
4. **Non-members get "not found", not "forbidden"**: 404 on stream, 409 `session_not_active` on
   send/answer/control, 200 `no_active_session` on prepare. Our runtime rejects with a mismatch
   error; a client cannot tell "not yours" from "gone" in eve (by design, hides existence).
5. **Admission-time check**: a message admitted while `sessionAccess` said yes still runs after the
   share is revoked (carol's queued follow-up ran after the row was deleted).
6. **Legacy sessions** (created by eve < 1.10) are open to every authenticated caller until they
   age out; `sessionAccess` is not called for them.
7. **Conversation tree (proven, see Phase 3)**: a declared subagent's child session gets the same
   member set as the root (same `$eve.session_readers` hash in `workflow.workflow_runs.attributes`),
   so Bob is refused on the child directly and via the parent's descendants route; Alice reads and
   sends on both, on both processes. Matches our "one owner per conversation tree".
8. **Create is unguarded** beyond channel `auth` (anyone authenticated may create; fine, same as ours).
9. Stubs route checks `allowToolStubs` before membership (403 for every non-operator), so it never
   reaches `sessionAccess`.

## Setup (diff from Step 1)

`env.sh`: `PROBE_PG_URL=postgres://world:world@127.0.0.1:55439/probe_owner`,
`WORKFLOW_POSTGRES_DEPLOYMENT_ID=eve-probe-owner`. `start.sh`: ports 4131/4132.

```sh
docker exec eve-probe-pg psql -U world -d world -c 'CREATE DATABASE probe_owner'
source env.sh && npx --package @workflow/world-postgres bootstrap   # 37 migrations + graphile schema
npx eve build && ./start.sh
```

`agent/tools/danger.ts`

```ts
import { defineTool } from 'eve/tools';
import { always } from 'eve/tools/approval';
import { z } from 'zod';

export default defineTool({
  description: "A side effect that always needs a person's approval.",
  inputSchema: z.object({ note: z.string() }),
  approval: always(),
  async execute(input) {
    return { done: input.note, pid: process.pid };
  },
});
```

`agent/mock-model.ts`: Step 1 mock, plus: when the last prompt message is a user message whose JSON
contains `danger`, stream `{type:"tool-call", toolCallId, toolName:"danger", input:'{"note":"probe"}'}`
and finish `tool-calls`; otherwise the Step 1 text reply.

`agent/channels/eve.ts` phase 1 (default membership):

```ts
export default eveChannel({
  auth: [
    httpBasic({ username: 'alice', password: pw }),
    httpBasic({ username: 'bob', password: pw }),
  ],
});
```

Several `httpBasic` entries in the array work as several users: a non-matching entry returns null and
`routeAuth` walks on. Principal = `{id:<username>, type:"user"}`.

Phase 2 adds `carol` and the hook, backed by a shared Postgres table (cross-process):

```ts
import { pool } from "probe-world";   // the host pg.Pool from Step 1
  sessionAccess: async (caller, { sessionId, request }) => {
    const { rowCount } = await pool.query(
      "select 1 from probe_share where session_id = $1 and principal_id = $2",
      [sessionId, caller.principalId]);
    console.log(`[sessionAccess] pid=… port=… caller=${caller.principalId}/${caller.principalType} …`);
    return rowCount === 1;
  },
```

`create table probe_share(session_id text, principal_id text, primary key(session_id, principal_id))`.

`agent/channels/leak.ts` (deliberately unauthenticated custom channel):
`GET /eve/v1/leak/:sessionId/attach` reads 3 events via the route arg `attachSession(id).stream()`;
`GET /eve/v1/leak/:sessionId/server-attach` the same via `sessions.attach(id)` from `eve/server`;
`POST /eve/v1/leak/:sessionId/end` calls `sessions.end(id)`.

`matrix.sh <user> <sid> <interactionId> [destructive]` curls each session route on both ports and
prints `user label :port status body`.

## Phase 1: baseline, default eve 1.16 (no sessionAccess)

Alice: `POST :4131/eve/v1/session {"message":"please do the danger thing"}` →
`wrun_01M9ZD5Z4W01PHZFGYKH3QRT01`; stream: `call.requested danger`, `interaction.opened`
(approval `Uxf4jZi2279ZpBdM`), `turn.paused`.

Bob, same session id, both processes (`logs/matrix-bob-default.txt`):

| route                  | :4131 | :4132 | body                                              |
| ---------------------- | ----- | ----- | ------------------------------------------------- |
| GET stream             | 404   | 404   | `Session not found.`                              |
| GET descendants/stream | 404   | 404   | `descendant_unavailable`                          |
| GET stubs              | 403   | 403   | `Tool stubbing is not permitted for this caller.` |
| POST `{}` prepare      | 200   | 200   | `{"ok":true,"status":"no_active_session"}`        |
| POST message           | 409   | 409   | `session_not_active`                              |
| POST answers deny      | 409   | 409   | `session_not_active`                              |
| POST cancel            | 409   | 409   | `session_not_active`                              |
| POST compact           | 409   | 409   | `session_not_active`                              |
| POST clear             | 409   | 409   | `session_not_active`                              |
| POST end               | 409   | 409   | `session_not_active`                              |
| POST reset             | 409   | 409   | `session_not_active`                              |

Session unaffected: still `turn.paused` afterwards; `grep -c bob` on the full stream = 0.

Alice through both processes: prepare B 200 `ready`; approve via B 202 → tool ran
(`"done":"probe","pid":3522848`), turn_0 settled; send via A 202 → turn_1 `probe-reply`; cancel via
B 202; compact via A 202; clear via B 202. Every `delivery.admitted` principal = alice. (Alice's
descendants call returned 400 `Invalid descendant path.` — needs a child path; Bob got 404 before
path validation, so membership runs first.)

## Phase 2: sessionAccess hook backed by a shared table

Alice creates `wrun_01M9ZD8T3H2R036Y9MBHG8N03M` via B, approval `5jgVbnV72yg3Kakw` pending.

- Bob and Carol, no share row: identical codes to the Phase 1 table on both ports. Hook log: every
  non-stubs route on both pids (A 3647555, B 3647554) logged `caller=bob/user … -> false` and
  `caller=carol/user … -> false` (stubs never reaches the hook). Zero hook calls for alice (member).
- Insert `('wrun_…N03M','carol')`: carol GET stream :4131 → 200; carol answers approve via :4132 →
  202, but the stream records `response.settled outcome refused, reason "Only the person who
requested this action can respond to this approval."` (approval response policy, second layer);
  carol message via :4131 → 202 (queued behind the paused turn).
- Delete the row: carol GET stream :4132 → 404; carol message :4131 → 409. No caching across
  requests or processes.
- Alice approves via :4131 → 202; tool runs (pid 3647555), turn settles; then carol's queued message
  (admitted while shared) runs as its own turn with principal carol, after the revoke.

## Phase 3: subagent tree (second build, fresh `probe_owner`)

`agent/subagents/helper/agent.ts`: `defineAgent({ description, model: mockModel, modelContextWindowTokens: 64_000 })`.
Mock: a user message containing `delegate` → tool-call `helper` `{"message":"child task"}`. Channel:
alice + bob, no `sessionAccess`.

Alice creates `wrun_01M9ZDE4HD6CR5Q2W0SD655K1S` ("please delegate this"); stream has
`child.opened helper sessionId wrun_01M9ZDE4R2235JT2ZKBZDTRWWB` at stream position 17 (the
`follow=false` body's line 0 is a heartbeat, so line 18 = position 17).

| caller | route                                                                               | :4131                        | :4132 |
| ------ | ----------------------------------------------------------------------------------- | ---------------------------- | ----- |
| alice  | `GET /session/<root>/descendants/stream?children=[{sessionId:<child>,position:17}]` | 200                          | 200   |
| alice  | `GET /session/<child>/stream`                                                       | 200                          | 200   |
| alice  | `POST /session/<child>` message                                                     | 202                          | 202   |
| bob    | descendants (same query)                                                            | 404 `descendant_unavailable` | 404   |
| bob    | `GET /session/<child>/stream`                                                       | 404                          | 404   |
| bob    | `POST /session/<child>` message                                                     | 409 `session_not_active`     | 409   |

`select id, attributes->>'$eve.session_readers' from workflow.workflow_runs` → root and child both
`60fe6403…cd58` (one hashed owner key); all 3 runs carrying the attribute share 1 distinct value.

Members are written only in the run-start attributes (`dist/src/hosts/workflow/runtime/workflow-runtime.js`,
`[SESSION_MEMBERS_ATTRIBUTE]: sessionMembersAttribute(n)`). No public `.d.ts` in eve 1.16 exposes a
member add/remove/transfer function (grep of `dist/src/**/*.d.ts` for addMember/removeMember/
setMembers/transferOwner/session_readers: 0 hits). Live: carol's admitted message did not make her a
member (404 after the share row was deleted).

## Point 3: server-side APIs bypass membership (proven)

```
GET  :4132/eve/v1/leak/<S2>/attach        (no auth) → 200, 3 events incl. delivery.admitted principal alice
GET  :4131/eve/v1/leak/<S2>/server-attach (no auth) → 200, same 3 events
POST :4132/eve/v1/leak/<S1>/end           (no auth) → 200 {"sessionId":"wrun_…QRT01","deliveryId":"49bd…"}
POST :4131/eve/v1/session/<S1> as alice  → 409 session_not_active   (Alice's session ended by the leak)
GET  :4131/eve/v1/session/<S2>/stream no auth → 401 unauthorized    (eve's own route still guarded)
```

A host must not expose `sessions.attach/end/prewarm/emitData` or a route's `attachSession` with a
caller-supplied session id unless it first runs its own owner check (e.g. compare
`ctx`/request principal with the owner it stored, or re-use eve's member set — eve exports no
public "is member" function; `readSessionMembers` is internal). Also keep off: `none()` (shared
anonymous principal), `localDev()` in production, `() => true` `sessionAccess`.

## Proof levels

- PROVEN (live, both processes): default membership refuses a non-member on all 11 session routes;
  member works on all; `sessionAccess` runs per request on both pids, admits and revokes from a shared
  table; approval responder policy refuses an admitted non-requester; server APIs and `attachSession`
  read and end any session without auth; admitted messages survive revoke.
- PROVEN (live): subagent child sessions carry the root's member set; non-member refused on child
  stream, child send and the parent's descendants route, on both processes; sending does not add a member.
- SOURCE (+ public-API grep): members written only at run start; no public API to add, revoke or
  transfer members.
- SOURCE + DOCS, not live: operator bypass for `localDev()` on a dev server and the `vercelOidc()`
  runtime principal (needs Vercel OIDC tokens / a dev server, not available in this self-hosted
  probe); legacy (<1.10) sessions open (needs a session written by eve < 1.10).

## Cleanup

- Stopped my process groups 3522692/3522695 (phase 1), 3647133/3647143 (phase 2), 3759969/3759972
  (phase 3); ports 4131/4132 free; 0 connections to `probe_owner` before each drop.
- `DROP DATABASE probe_owner` done (twice: after phase 2 and after phase 3). Container `eve-probe-pg` left running; other probes' databases
  (`probe_mirror`, `probe_regen`, `probe_team`, `world`) untouched.
- Copy `scratchpad/eve-probe-owner` deleted after this file was written (see final report).
- `eve build` reused the existing sandbox template image; no new docker image or container.
