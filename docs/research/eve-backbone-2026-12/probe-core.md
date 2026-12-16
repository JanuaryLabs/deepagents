# eve 1.16.0 durable core under failure (backlog #7360, probe "core")

Date 2026-12-16. Base: step 1 setup (`eve-backbone-probe.md` "Step 1"), copied to `scratchpad/eve-probe-core` (now deleted). eve 1.16.0, @workflow/world-postgres 5.6.3 on a host `pg.Pool`, ai 7.1.7 `MockLanguageModelV4` (no paid calls), Node 26.14.0. Two `eve start` processes from one build: A :4151 (schedules on), B :4152 (`--no-schedules`). Code and the raw execution log are kept in `~/.claude/scratch/eve-backbone-probe-core-artifacts/` (`exec.ndjson` = every model call and tool execution with pid, port, callId).

## Setup deviations (read first)

- **Own Postgres container, not `eve-probe-pg`.** The shared container hit `max_connections=100` (`FATAL: sorry, too many clients already`): the peer probes held 4 x 20 pooled connections (`probe_owner`/`probe_mirror`, apps `eve-probe-4121/4122/4131/4132`). My two processes need about 2 x 22. I dropped my `probe_core` database there and ran `docker run -d --name eve-probe-core-pg -p 127.0.0.1:55449:5432 postgres:17 -c max_connections=200` (image already local), database `probe_core`, `WORKFLOW_POSTGRES_DEPLOYMENT_ID=eve-probe-core`. **Peers should know: 2 eve processes per probe at pool max 20 = ~44 connections, so the shared container fits only two probes.**
- `WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS=30` (inherited from step 1). **The default is 300 s** (`@workflow/world-postgres/dist/job-lease.js`: `DEFAULT_RUN_LEASE_LOCK_STALE_SECONDS = 300`). Crash-recovery times below scale with this value.
- First smoke run while the shared container was saturated showed the same HELLO model step executed twice (B at 12:28:25.577, then A at 12:28:26.684; stream recorded only A's). Every run on the healthy container executed each step once. Cause not proven (likely a step attempt whose commit failed for lack of connections, then redelivered).

## Harness

`agent/mock-model.ts`: scripted mock. The last user message carries `SCN:<scenario> TAG:<tag>`; tool results after it pick the next move. CRASH: `fast_step` -> `slow_step{seconds:20}` -> text. LONG: `slow_step{60}` -> text. APPROVE: `gated` -> text. SBX: `sbx_step{60}` -> text. Every call logs `{pid, port, call, scn, tag, next, seenResults}` plus a `promptDump` of the messages after the user turn.

Tools (`agent/tools/`): `fast_step` (logs start/end), `slow_step` (logs start, a tick each second, `aborted` when `ctx.abortSignal` fires, end), `gated` (`approval: always()`), `sbx_step` (`ctx.getSandbox()` then `sandbox.run({command:"sleep 60; echo slept"})`, Docker sandbox).

`c.sh <port> <method> <path> [json]` = curl with basic auth; `ev.sh <port> <sid>` = compact view of `GET /eve/v1/session/:id/stream?follow=false`.

## 1. Crash mid-turn (SIGKILL the process running step 2): PASS with a caveat

Commands: `c.sh 4151 POST /eve/v1/session '{"message":"SCN:CRASH TAG:k1"}'`, wait for `slow_step` start in exec log, sleep 3 s, `kill -KILL <server pid from the log>`. Run twice (k1: victim B, k2: victim A).

k2 exec log (abridged):

```
12:31:51.114 pid A model call 1 -> fast_step
12:31:51.124 pid A fast_step start / end            callId c_k2_fast_step_…114
12:31:51.154 pid A model call 2 -> slow_step
12:31:51.157 pid A slow_step start                  callId c_k2_slow_step_…154
12:31:54.211 kill -KILL A
12:32:22.613 pid B model call 1 -> slow_step   (prompt below)
12:32:22.620 pid B slow_step start                  callId c_k2_slow_step_…613   (NEW call id)
12:32:42.627 pid B slow_step end (20006 ms)
12:32:42.655 pid B model call 2 -> text; turn completed
```

Stream (k2):

```
12:31:51.125 call.settled  c_k2_fast_step…  completed
12:31:51.156 call.started  c_k2_slow_step_…154
12:32:22.575 call.settled  c_k2_slow_step_…154  outcome "abandoned", reason "step-interrupted"
12:32:22.617 call.requested c_k2_slow_step_…613  (owner run_2)
12:32:42.627 call.settled  c_k2_slow_step_…613  completed (pid B)
12:32:42.658 turn.settled turn_0 completed
```

What the model saw on recovery (promptDump, B call 1): the fast_step call and its saved result, then a **user** message:

> An infrastructure failure interrupted your previous attempt at this step before its results were saved. It made these tool calls: - slow_step {"tag":"k2","seconds":20}: The step running this call was interrupted. The call may or may not have taken effect. Before repeating a call that changes anything outside this conversation, check whether it already took effect.

B's log: `[world-postgres] Released 1 Graphile job(s) whose locks went unrenewed for 30s, for redelivery`. The killed `eve start` parent exits too (`Built server process exited unexpectedly (code=null, signal=SIGKILL)`); nothing restarts it, a supervisor must.

Verdict:

- Other process resumes the turn: **yes** (both runs). Proven.
- Step 1 (fast_step) re-executed: **no** (one start per run; its saved result is replayed into the prompt). Proven.
- Step 2 re-executed: **not by eve.** eve marks the interrupted call `abandoned/step-interrupted` and re-runs the _model call_ of the interrupted step with a note; the model decides. My scripted model re-called `slow_step` (new callId). A real model may or may not. So an interrupted tool is at-most-once from eve, and any rerun is a model decision with a new call id. Proven.
- Time to recover: 40.4 s (k1) and 28.4 s (k2) from SIGKILL to the next model call, with a 30 s stale window. With the default 300 s window, expect ~5 min (inferred from the code, not measured).
- Stream: an `abandoned` call.settled + `model.settled abandoned`, then a fresh model run; the turn keeps its id and completes. No error surfaced to the client.

## 2. Approval across a crash: PASS

`c.sh 4151 POST /eve/v1/session '{"message":"SCN:APPROVE TAG:a1"}'`. The parking step ran on B (model call log pid B, 12:33:14.410). Stream: `interaction.opened` (interactionId `wBqviCbsuT2gEuWT`, kind approval), `turn.paused`, `delivery.settled outcome awaiting-input`.

While parked: `graphile_worker.jobs` had **no job for the session and no locked job at all**; the run is `running` in `workflow_runs` and waits on hooks only. No compute is held. Proven (DB snapshot).

`kill -KILL B` at 12:33:28.09, then `c.sh 4151 POST /eve/v1/session/$SID '{"answers":[{"interactionId":"wBqviCbsuT2gEuWT","optionId":"approve"}]}'` at 12:33:29.12 -> 202. Stream: `interaction.settled accepted` 12:33:29.184, `call.started clearedBy interaction` .187, `call.settled completed` (pid A) .188, turn completed .209. `gated` executed once (pid A). Resume latency after the answer: ~70 ms. No stale-lock wait, because nothing was locked.

## 3. Cancel across processes: PASS, ~2 s

LONG turn (slow_step 60 s); cancel posted to the process that is _not_ running the tool, with `{"turnId":"turn_0"}`. Three runs:

| run | runner | cancel via | cancel sent  | turn.settled cancelled | tool saw abortSignal (1 s tick) |
| --- | ------ | ---------- | ------------ | ---------------------- | ------------------------------- |
| x1  | A      | B          | 12:33:47.193 | 12:33:49.261 (+2.07 s) | 12:33:50.013                    |
| x2  | B      | A          | 12:36:45.864 | 12:36:47.899 (+2.04 s) | 12:36:48.668                    |
| x3  | B      | A          | 12:36:54.135 | 12:36:56.179 (+2.04 s) | 12:36:56.938                    |

Stream: `delivery.admitted source {control:"cancel"}`, `call.settled outcome "interrupted" reason "turn-cancelled"`, `model.settled interrupted`, `turn.settled cancelled` with `cause.deliveryId`, `delivery.settled applied`. `workflow_events`: first `hook_received` 30 ms after the request, a second `hook_received` ~2 s later when the running step picked it up, so the ~2 s is the running step's poll of the cancel hook (inferred from event timing, not read in source). `ctx.abortSignal` fires; a tool that ignores it keeps running until it returns (the stream says cancelled ~0.7 s before my 1 s-tick tool stopped).

## 4. End while a turn runs (#7345 class): PASS for what eve owns

a) Plain tool (e1): LONG on A, `POST /end {"reason":"probe end race"}` via B at 12:34:10.10. The tool's `abortSignal` fired (logged `aborted` at 12:34:12.917, 2.8 s later at 1 s tick resolution). After end:

- `POST /session/$SID` message, `/cancel`, `/end` -> all `409 {"code":"session_not_active"}`. Clean.
- Stream follow and `follow=false` -> `410 {"code":"session_expired","error":"Session history is no longer available."}` immediately: the default retention policy deletes private session data on end (docs: "Outside development, the default policy requests deletion when private and unknown-audience sessions end"). If our layer needs the transcript after end, it must keep it itself or change run-data retention.
- DB: session run `completed` + `expired_at` set; the session's companion `sessionTimeoutWorkflow` run was created at 12:34:12.159 (the turn ending armed the idle timer) and `cancelled` 10 ms later. No open `workflow_waits`, no hooks, no Graphile jobs left for either run. Nothing armed.

b) Sandbox (s1): `sbx_step` opened a Docker sandbox (`eve-sbx-eb49…`, label `eve.sandbox.tag.sessionId=$SID`) and ran `sleep 60` (seen in `docker exec … ps`). `POST /end` via A at 12:35:29.87. By 12:35:39 the container was **removed** (`docker ps -a` empty for the label); run `completed` 12:35:32.114, companion run `cancelled` 12:35:31.955, 0 open waits. The tool never logged its `end` line (sandbox.run neither returned normally within 60 s; whether it rejected or stayed pending inside B is unproven). For comparison, live sessions carry a 5-minute `workflowEntry` wait (the sandbox `idleTimeoutMs` default, docs sandbox/index.mdx:214) and a `sessionTimeoutWorkflow` wait; the ended session kept neither.

Not tested: end while the session's step is mid-crash/redelivery; end on a session whose sandbox is shared with idle resumable tasks.

## 5. Idempotency: PASS

- Follow-up with `idempotencyKey:"key-1"` to A, then 1 s later the same to B -> same `deliveryId 68aabc53…` both times; one `delivery.admitted`, one turn (turn_1), one model call for tag i1.
- Same key `key-2` sent to A and B concurrently -> same `deliveryId bd4daf22…`, one turn (turn_2), one model call.
- Create with `operationId:"op-1"` to A and B concurrently, then again to A -> all three return `wrun_01M9ZDNBN1…` and `deliveryId delivery:eve:op:b9aa…`; one model call for tag o1. (Docs warn simultaneous creates can return different IDs; here they did not.)

## Summary for #7360

| concern (our code today)                                               | eve 1.16 + world-postgres 5.6.3                                                                                      | proof                                    |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| crash recovery of a turn on another process (pg-boss queue + executor) | yes; completed steps not rerun; interrupted tool marked abandoned and handed back to the model with a note           | probed x2                                |
| recovery latency                                                       | stale-lock window + a few s (28–40 s at 30 s; default 300 s)                                                         | probed at 30 s; default read from source |
| interrupted tool rerun                                                 | never by eve; the model may re-call it (new callId); exactly-once is the tool's job                                  | probed                                   |
| approvals survive the parking process dying; answer anywhere           | yes, ~70 ms resume, no compute or lock held while parked                                                             | probed                                   |
| cross-process cancel                                                   | yes, ~2.0 s to `turn.settled cancelled`; tool gets `abortSignal`                                                     | probed x3                                |
| end mid-turn                                                           | turn stops, sandbox container removed, timers cancelled, later calls 409; history deleted (410) by default retention | probed (plain + Docker sandbox)          |
| idempotent delivery / create                                           | yes across processes, sequential and concurrent                                                                      | probed                                   |
| process supervision                                                    | none: a killed server takes its `eve start` parent down                                                              | observed                                 |

## Cleanup

- My eve processes stopped by process group (A/B groups 3863432, 3863435 last; earlier groups 3533009/3533012, 3653421/3653424, 3717071/3717074, 3783967, 3809336 stopped or SIGKILLed during probes). Kills were only my own server PIDs: 3653700, 3717129, 3717128.
- `probe_core` dropped from `eve-probe-pg` (shared container left running, untouched otherwise).
- My container `eve-probe-core-pg` removed (with its `probe_core`).
- Sandbox container of my s1 session was removed by eve itself; the other `eve-sbx-*` containers on the host belong to peer sessions (not in my runs) and were left alone.
- Copy `scratchpad/eve-probe-core` deleted; harness code and exec log kept in `~/.claude/scratch/eve-backbone-probe-core-artifacts/`.
