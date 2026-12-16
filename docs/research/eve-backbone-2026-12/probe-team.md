# eve 1.16.0 probe: Codex team semantics on eve tasks (#7360)

Date 2026-12-16. Base: step 1 setup (`eve-backbone-probe.md`), copied to `scratchpad/eve-probe-team` (deleted at the end).
DB `probe_team` on `eve-probe-pg` (dropped at the end), `WORKFLOW_POSTGRES_DEPLOYMENT_ID=eve-probe-team`.
Ran ONE `eve start` process (port 4141), pool `max` 6: the shared container was at its `max_connections=100`
(`FATAL: sorry, too many clients already` at first; other probes held 70+), so a second process would have starved the peers.
Team semantics are per session, so one process suffices. Mock models only (AI SDK `MockLanguageModelV4`), no paid calls.

## Verdict

1. **eve-native queue-only delivery: does not exist in 1.16.** Every eve route from a child result to a parent either holds the
   parent turn open (tasks) or starts a turn (queue delivery, subscription events, hook `continue`). Proven for tasks and
   `turnPolicy:"queue"`; the others are doc-level (quoted below).
2. **A held turn holds no compute.** The parent turn stays open (no `turn.settled`) until the child finishes, but the parent
   workflow run has no running step during the wait (DB `workflow.workflow_steps`). It costs one extra parent model call per
   batch of arriving results, and the turn stays open (new user messages steer it rather than start a turn).
3. **Our layer can emulate Codex exactly enough, on eve primitives, small code (~90 lines):** detached child via `ctx.to(<custom
channel with receive()>)` (not a task, parent turn ends at once), child `turn.settled` hook writes to our Postgres inbox,
   a `defineDynamic` user-role instruction injects unread results at the parent's next turn (once, ahead of the turn input,
   persisted in history), and a `wait_agent`-style `execute` workflow tool suspends on `createHook` until the child hook
   `resumeHook`s it (no compute while waiting). All four proven live.
4. **Costs / limits of the emulation:** the detached child is a ROOT-agent session (`ctx.to` only starts root sessions on a
   channel), so declared-subagent isolation (own tools/instructions/model) is lost: the worker profile must be chosen by
   `defineDynamic` on the root keyed on the session (channel/state). `ctx.to()` throws in delegated sessions, but a detached
   child is a root session, so grandchildren work only through the same root path. No eve `[Tasks]` note, `eve__task_cancel`,
   32-task cap or `child.opened` lineage for detached children: we own list/cancel/cap/lineage (our `team_child` table is the
   equivalent of Codex's registry). eve UI/channels show nothing of the team.
5. **Cancel and cap (native tasks):** `eve__task_cancel` ends the task at once (`task.ended cancelled task-cancel`), the parent
   turn then ends normally, and the child's in-flight step stopped (~2 s, no WORKER-DONE ever logged). Cap: exactly 32 working
   tasks; the 33rd call fails with `TOO_MANY_TASKS` (`cause.policy: task-limit`).

## Files (in the deleted copy)

`agent/lib/script-model.ts`: scripted `MockLanguageModelV4` shared by root and `worker`. Picks the last user message with
`CMD:<X>` or `sleep <ms> job-<id>`, counts tool calls and `<task_result id=` after it, emits tool calls or text; writes every
prompt to `logs/prompts/<who>-<pid>-<n>.json`. Worker mode: `sleep N job-X` -> call `slow{ms:N}` -> text `WORKER-DONE job-X ...`.

- `agent/subagents/worker/agent.ts` (`defineAgent({description, model: scriptedModel("worker"), modelContextWindowTokens})`) + `tools/slow.ts` (in-step `setTimeout`).
- `agent/tools/slow.ts` (root copy, for detached children), `agent/tools/nap.ts` (`task` workflow tool, `await sleep("20s")`).
- Team layer (the emulation):

```ts
// agent/channels/team.ts — destination with receive(); a channel with routes: [] is NOT registered (see refusals)
export default defineChannel({
  routes: [GET("/team/ping", async () => new Response("team"))],
  async receive({ message, target, ...send }, { from }) {
    return await from(`team:${target.key}`).send(message, send);
  },
});

// agent/tools/spawn_detached.ts — plain defineTool, returns at once; NOT a task
const key = `${ctx.session.id}:${ctx.callId}`;
const delivery = await ctx.to(team, { key }).send(message, { auth: ctx.session.auth.current ?? undefined, idempotencyKey: key });
await db().query("insert into team_child(child_session,parent_session) values ($1,$2) on conflict do nothing", [delivery.sessionId, ctx.session.id]);
return { childSessionId: delivery.sessionId };

// agent/hooks/team-inbox.ts — child side, runs in the child session
"turn.settled": look up team_child by ctx.session.id; body = reply(ctx.view, event.data.turnId) parts joined;
  insert into team_inbox(parent_session, child_session, body); then resumeHook(`team-wait:${ctx.session.id}`, { body }) in try/catch.

// agent/instructions/team-inbox.ts — parent side
export default defineDynamic(async (ctx) => {
  const rows = await ctx.memo(["team-inbox", ctx.turn?.id ?? null], () =>
    select child_session, body from team_inbox where parent_session=$1 and not consumed order by id);
  return rows.length ? defineInstructions({ role: "user", content: rows.map(r => `CHILD-RESULT from ${r.child}: ${r.body}`).join("\n") }) : null;
});

// agent/tools/wait_child.ts — wait_agent emulation
async execute({ childSessionId, timeoutSeconds }) {
  "use workflow";
  const hook = createHook<{ body: string }>({ token: `team-wait:${childSessionId}` });
  const early = await takeInbox(childSessionId);            // "use step": update ... set consumed=true returning body
  if (early) return { status: "completed", via: "inbox", body: early };
  const r = await Promise.race([hook.then(() => ({ status: "completed", via: "hook" })),
                                sleep(`${timeoutSeconds}s`).then(() => ({ status: "timeout", via: "timer" }))]);
  return { ...r, body: r.status === "completed" ? await takeInbox(childSessionId) : null };
}
```

Tables (our store, `team-db.ts`, own `pg.Pool max 2`): `team_child(child_session pk, parent_session)`,
`team_inbox(id, parent_session, child_session, body, consumed bool, created_at)`.

## Probe 1: native subagent task, parent tries to end the turn early

`POST /eve/v1/session {"message":"CMD:P1LONG"}` (worker sleeps 30 s in its `slow` tool). Parent stream (session `wrun_01M9ZDGPGNP32K7QPYAZGJNV0C`):

```
12:33:57.810 turn.started turn_0
12:33:57.854 task.started worker-96v6ph kind=agent
12:33:57.873 content.completed phase=reply "P1 parent: ending turn early"   (model finishReason stop)
   ... no events for 30 s, no turn.settled ...
12:34:28.013 call.settled completed output "WORKER-DONE job-P1LONG slept 30000ms"
12:34:28.027 content.completed "P1 parent got 1 task_result(s)"           (model called again, same turn_0)
12:34:28.027 turn.settled completed turn_0
```

Parent run's `workflow_steps`: last step before the wait `applyRunMessagesStep` completed 12:33:57.972, next step 12:34:28.011.
No running parent step during the 30 s; the only running step was the child session's `turnStep` (the in-step sleep). Mid-wait
`graphile_worker.jobs`: 1 locked job (the child's). => turn held, compute not held (DB-level proof). Same with 8 s (`CMD:P1`).

What the parent model saw after the receipt (prompt file): tool result `Started task worker-dyx0ae. Its result will arrive in a
<task_result> message...`, a `[Tasks]` user note listing the working task, eve's "Tasks" guidance user note ("Ending your reply
doesn't end your turn. While tasks work, eve holds your turn and calls you again with each result."); on resume:
`<task_result id="worker-dyx0ae" tool="worker" status="completed">WORKER-DONE ...</task_result>` as a user message, then a
`[Tasks]` note listing it as idle.

## Probe 2: any queue-only route to an idle parent?

| Candidate                                              | Result                                                                                                                                                                                                                       | Proof                   |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Native task result while parent idle                   | Impossible: a working task holds the turn, so the parent is never idle while a child works (`tasks.md`: "No result ever starts a turn on its own. An idle resumable task doesn't hold the turn.")                            | probe 1 (live)          |
| Follow-up with `turnPolicy:"queue"` to an idle session | Starts a turn at once (`turn.started turn_3`, model called)                                                                                                                                                                  | live, P3 parent session |
| Client `attach(id, { inbox })` / `session.state.inbox` | Opaque signed lookup handle that lets sends skip a session lookup (`guides/client/index.mdx` "Faster sends with inbox", `EVE_INBOX_HANDLE_SECRET`). Not a message inbox.                                                     | doc                     |
| Request body modes                                     | Only `"steer"` or `"queue"` (+ `answers`, which answer only open requests) (`channels/_parts/eve/session-routes.mdx:41,49`)                                                                                                  | doc                     |
| Channel subscription events (`emit`/`onEvent`)         | "queued (`turnPolicy:"queue"`)... the event waits for the turn to end and runs as the next turn" (`subscriptions-and-handoff.mdx:93-94`): a wake                                                                             | doc                     |
| Hook `continue()` on `turn.settled`                    | Continues/starts a turn: a wake (`guides/hooks.md`)                                                                                                                                                                          | doc                     |
| `defineState` written by the child                     | State is per session; a declared subagent "Starts empty" (`subagents/index.mdx` isolation table); a child hook runs in the child's session; parent hooks see `task.ended`/`call.settled` only while the parent turn is held  | doc                     |
| `task(input,ctx)` / `serve` receipt pattern            | Both are tasks: hold the turn until done; `ctx.agent` sessions "end when the run finishes, which cancels any turn still running" (`delegation-and-dynamic.mdx`), so a fire-and-forget `ctx.agent` inside a task dies with it | doc                     |
| `ctx.to(channel).send` from a root tool                | Starts an independent session that "has no parent, and keeps running after the tool returns" — the only non-task spawn; delivery back is ours                                                                                | live (probe 3)          |

## Probe 3: emulation (live)

Spawn: `CMD:P3SPAWN` on parent `wrun_01M9ZDEYEHHBH76WN3BV5KCTKA`:

```
12:33:00.516 call.requested spawn_detached
12:33:00.537 call.settled {"childSessionId":"wrun_01M9ZDEYKCRW57SYJCBT0ZZKKR"}
12:33:00.576 turn.settled completed turn_0            <- 90 ms after turn.started; child still working
```

Child (root agent on channel `team`) ran `slow` 8 s; log:
`[team-inbox hook] turn.settled session=wrun_01M9ZDEYKCRW... isChild=true` / `delivered to parent=wrun_01M9ZDEYEHH...: WORKER-DONE job-P3 slept 8000ms`.
Parent stream after the child finished: 15 lines before, 15 lines after (no wake). `team_inbox` row id 1 written 12:33:08.632.
Next user turn `CMD:P3CHECK` at 12:33:17: prompt order

```
system  instructions
user    CMD:P3SPAWN
assistant tool-call spawn_detached / tool tool-result / assistant "P3 parent: ... ending turn"
user    CHILD-RESULT from wrun_01M9ZDEYKCRW...: WORKER-DONE job-P3 slept 8000ms ...   <- injected ahead of the turn input
user    CMD:P3CHECK
```

Turn after (`CMD:P3CHECK2`): the CHILD-RESULT message stays in history once and is not re-added (unchanged content).
= Codex `drainLeadingQueueOnly` (result at the start of the next turn, no wake).

wait_agent: `CMD:P3WAIT` -> `spawn_detached` (child sleeps 6 s) -> `wait_child{timeoutSeconds:40}`:

```
12:36:23.751 call.requested wait_child
12:36:29.865 call.settled {"status":"completed","via":"hook","body":"WORKER-DONE job-P3W slept 6000ms ..."}
12:36:29.877 turn.settled
```

Steps 12:36:23.82–12:36:29.78: only the child's `turnStep` ran; the parent run and the wait_child run had none (suspended on
the hook). Row consumed (`consumed=t`); next turn `CMD:P3WCHECK` saw `childResults=[]`, so a waited result is not injected again.

## Probe 4: cancel and cap (native tasks)

Cancel (`CMD:P4CANCEL`, worker sleep 30 s): `task.started worker-51kae5` 12:34:59.884 -> `eve__task_cancel` -> 59.937
`call.settled interrupted reason task-cancel`, `task.ended cancelled task-cancel`; tool answer `Stopped worker-51kae5; it won't
report back.`; parent `turn.settled` 59.972. The child session had started its `slow` call (worker model #20 logged), its
turnStep ended 12:35:02.002 (2 s, not 30 s), and no `WORKER-DONE job-cancel` ever appeared. No `child.opened` reached the
parent stream (cancel came within ~50 ms). Docs call local child shutdown best effort.

Cap (`CMD:P4CAP`, 33 parallel calls of the `nap` task tool, 20 s durable sleep): 32 `task.started`, call 33
`TOO_MANY_TASKS` "32 tasks are already working (nap-…)", `cause.policy: task-limit`. The held turn resumed 3 times as results
arrived in batches (1, 18, 13) — 3 extra parent model calls — and settled at 12:35:31.836 with 32 `task.ended`.

## Refusals and fixes

1. `ctx.to(eveChannel, {})`: `ctx.to(): channel "eve" does not implement receive(). Declare a receive hook on the channel to accept cross-channel sessions.`
2. `defineChannel({ receive })` without `routes`: build error `r.routes is not iterable`.
3. `defineChannel({ routes: [], receive })`: builds, but `ctx.to(): the channel passed as the first argument is not registered in this agent's channels/` — a channel with no routes is absent from `.eve/agent-summary.json`; fixed with one dummy `GET` route.
4. curl `follow` stream killed by `timeout` leaves a 4096-byte partial buffer: read with `follow=false` after the fact.
5. Postgres `max_connections=100` exhausted by peer probes: ran one process with pool max 6.

## Proof levels

- Turn held / no compute while held; native cancel; 32 cap; queue policy starts a turn; detached spawn + inbox + next-turn
  injection + wait without compute: **PROVEN live** (streams, DB step rows, logs) on one process.
- Subscription events, hook `continue`, `inbox` handle, per-session state isolation: **DOC** (1.16 docs quoted), not run.
- Multi-process behaviour of the emulation (hook/instruction on different workers): **NOT RUN** (connection budget); the
  pieces only use Postgres and eve's durable hooks, so expected to hold, unproven.
- Race not closed in the probe: `team_child` row is inserted after `ctx.to` returns; a child finishing faster than that insert
  would deliver nowhere. Production should pass lineage in the spawn (`send` `context`/session state) and insert first.
  `wait_child` creates its hook before reading the inbox, but per the docs only `await hook.getConflict()` guarantees the
  hook is registered; a child that settles between the inbox read and registration would leave the wait to its timeout
  (the row stays for the next turn). Production should `await hook.getConflict()` first. Not exercised.

## Cleanup

Stopped my process groups (PIDs 3671686, 3759798, 3776389, 3923641; ports 4141/4142 free); dropped database `probe_team`;
deleted `scratchpad/eve-probe-team`. Container `eve-probe-pg` left running. The step-1 build image is untouched.
