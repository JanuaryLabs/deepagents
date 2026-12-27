# Zukhruf — Design

> Status: design notes from an exploratory session. Distinguishes **Built** (implemented + verified)
> from **Designed** (decided, not yet implemented) from **Open** (deliberately deferred).

## What Zukhruf is

Zukhruf is an **internal DSL for declaring an agent**, plus a **runtime that executes that
declaration as a background agent**. A `zukhruf/` directory is a self-contained _deployable unit_:
the file layout is the configuration.

It is built on `@deepagents/context` primitives (`agent()`, `ContextEngine`, fragments,
the `stream/` subsystem) and the `AgentSandbox` of `@deepagents/sandbox`.

## First principle: declaration ⟂ runtime

The single most important rule. The thing that _describes_ an agent must be separate from the thing
that _runs_ it.

- **Declaration layer** (the DSL) — pure data, **zero side-effects**, depends on
  `@deepagents/context` for **types only** (never `agent()` / `ContextEngine` / `chat()`).
  Importing a declaration spins nothing.
- **Runtime layer** — the only code that touches the execution engine. Owns conversations,
  engines, sandboxes, durability, and lifecycle.

We rejected an earlier shape (`defineAgent(...).open().send()`) because it bolted runtime methods
onto the declaration. We also rejected the name "client" for the runtime — a client _consumes a
service_; this thing _executes a declaration_. It is the **runtime**.

## The three lifetimes

Every design question reduces to "which lifetime does this belong to?"

| Lifetime         | What                                                              | Backed by                                              |
| ---------------- | ----------------------------------------------------------------- | ------------------------------------------------------ |
| **Declaration**  | the agent spec (model, sandbox factory, instructions) — immutable | source files                                           |
| **Conversation** | one `(chatId, userId)` thread, across turns and restarts          | `ContextStore`                                         |
| **Turn**         | one durable run (a user message → the agent's response)           | `StreamStore` (in-flight), then committed to the chain |

Placement falls out of this: store → conversation, sandbox → conversation, stream → turn.

## Background-agent model: "conversation with long turns" _(Built)_

Zukhruf is not a request/response chatbot. It is a **conversation whose turns are durable
background runs**.

- A **turn is the durable run**. The caller supplies an idempotency key in `TurnInput.id`; the
  runtime deterministically scopes it by `(userId, chatId)` and uses the derived value as both
  `streamId` and assistant message id. Re-execution would require splitting those attempt
  identities.
- A turn may grind through many tool-steps and **outlives the client connection** — if the user
  leaves, the turn keeps running; on return they reconnect and observe.
- Turns **serialize per conversation** (at most one in-flight). This naturally dissolves the
  context-store concurrent-turn-loss risk — there is no interleaving to drop. It also forces a
  contract decision (see Open: mid-turn message).
- The executor is a **turn-executor**, not a perpetual brain: it wakes when a turn is queued,
  drives the loop to completion, commits, and sleeps. "Background" = the in-flight turn outlives the
  connection, _not_ that the agent never rests.
- Control: **cancel** (terminal) and **pause** (semantics Open). Each turn self-terminates (the
  agent loop ends), so runaway shrinks to "one turn runs long" — bound it with per-turn
  step/token/time caps (Open), not a global kill-switch.

Three roles: **enqueue** (on a user message — store input, register stream, return; executes
nothing) → **work** (a persistent executor drives the turn, persists, commits, marks terminal) →
**observe** (client watches the durable stream; comes and goes freely).

## Automatic compaction

Zukhruf owns the compaction lifecycle; `@deepagents/compaction` owns the AI SDK
message transformation. Configure `compaction` on `defineAgent`, alongside
`instructions`, with an explicit summarization `model`, a non-empty `triggers`
array, and `targetTokens`. Import `tokensExceed`, `messagesExceed`, and
`cacheLikelyCold` from `@deepagents/compaction`. Triggers are evaluated in
order; the first match requests compaction. The threshold helpers match strictly
above their positive integer thresholds. Set token thresholds above the target
so later steps have headroom. The package's `keepLastMessages`, `countTokens`,
and summary `instructions` options are also available. Omitting the
configuration disables automatic compaction.

Before each model step, the context agent resolves reminders and mailbox input,
then calls Zukhruf through the native AI SDK `prepareStep` hook. Zukhruf applies
the saved checkpoint and supplies each trigger the same
`{ messages, tokens, cacheAgeMs, cacheRetentionMs }` snapshot of the current
model context. Custom triggers may be async; errors stop sampling. Message
counts include summaries and tool messages. A matching trigger requests
summarization even below `targetTokens`, which only caps the result. SDK message
overrides carry forward during the tool loop; the displayed transcript continues
to receive the original assistant and tool output.

`cacheLikelyCold()` requests compaction when prompt-cache evidence reaches its
inferred provider retention window. Native SDK step callbacks record positive
cache reads/writes under `chat.metadata.zukhruf.promptCache`, independently of telemetry.
The observation uses request-start time, read from the stack's `clock` like the
age it is later compared with, and is reused only for the same branch,
model, instructions, tool definitions, SDK request settings, and matching message
prefix. The native `onStart` hook captures tools and settings before `prepareStep`;
tool input schemas use the SDK's `asSchema` conversion. Missing evidence, a backward
clock, or a changed scope yields an undefined `cacheAgeMs`, so the trigger does
not match. A successful response without cache reads/writes clears the observation.
Native `include.requestBody` exposes the effective provider cache configuration,
including middleware settings. OpenAI and Anthropic policies are inferred from
that request and the model: OpenAI reads `openaiModelCapabilities` for the
requested model (the response model is a dated snapshot), and an OpenRouter
route reads the routed response model; OpenRouter additionally requires a known
upstream provider. Anthropic's observed cache-write TTLs take precedence over
requested breakpoints; ambiguous mixed windows stay unknown. The inferred window
is persisted with the observation. Unknown policies remain inactive. Custom
providers can use `cacheLikelyCold({ retentionMs })`. This remains an age
heuristic rather than provider cache-status detection; see the compaction
package README for policies.

The stack's `clock` is required and has no fallback to `Date.now` (#6864): the
age compares two readings of the same clock, so a test moves its own clock
instead of replacing `Date.now`, which every test of the process shares. With
telemetry off, the AI SDK runs the step after a tool call outside the caller's
async context, so a `Date.now` that answers the calling test read the real time
there. The runtime's other timestamps (`deletedAt`, `archivedAt`, `titledAt`, a
lost turn's `finishedAt`) stay on `Date.now`: they are records, not ages the
runtime measures, and the archive schedules the idle stop at `archivedAt` on
pg-boss, which runs on the real time.

The checkpoint is stored under `chat.metadata.zukhruf.compaction`. It contains the
covered source-message count, a SHA-256 fingerprint of that model-message prefix,
and its replacement. Persistence happens before adoption. Each fresh turn checks
the fingerprint against its original history before reusing the checkpoint, so
rewinds and changed history cannot inherit a summary of an incompatible prefix.
An incompatible checkpoint falls back to the original transcript. Queued turns
serialize per conversation, and metadata updates preserve sibling runtime fields.

Provider errors, cancellation, or an unusable summary stop sampling. The original
transcript and the last successfully stored checkpoint survive. Summary usage is
tracked on the conversation. Runtime token triggers and targets cover estimated
message content, instructions, tools, and structured-output schema. Standalone `compact()`
covers only messages: runtime subtracts its envelope before calling it and
reports the combined estimate afterward. Output headroom is reserved separately.
An envelope at or above the target fails before a summary call.

The runtime stores per-step measured input under `chat.metadata.zukhruf.inputUsage`.
An unchanged scope and projected prefix reuse that measurement plus the estimate
of appended messages. Cached input is included; output/summary usage is not added
again. The baseline survives restarts without telemetry, resets with changed
settings/history or applied summaries, and rejects native-compaction/aggregate
usage. Explicit custom counters take precedence and receive only messages.
The default character estimate is approximate across models, languages and provider
framing. This integration does not enable native provider compaction.
Summarizer input sizing and real-model preservation evaluations remain tracked in
[compaction problems](../../compaction/problems.md).

The native writer exposed by `chat(agent, { onStream })` emits persistent
`data-compaction` parts (`started`, `completed`, `failed`, `restored`), typed by
the public `CompactionEvent` union. The chat stream saves them through its existing
step/end callbacks; no separate event store or outer stream wrapper is needed.
AI SDK `onData` receives them, while native model-message conversion excludes
them. `completed` follows the checkpoint write. Custom data chunks flush without
waiting for a full text batch. DevTool displays expandable entries in the transcript,
including after reopening. New events mark `tokenScope: "request"` and show estimated
input tokens; historical unmarked events remain message estimates. Cancellation
remains the turn's durable `cancelled` status, since it can close the stream
before a terminal compaction event.

## Durability = stream durability _(Built)_

"Durability" here means **resumable streams**: a consumer can disconnect / reload / have its host
crash, then reconnect and resume an in-progress turn without re-running the model.

`@deepagents/context` ships the machinery (`StreamManager`, `StreamStore` [sqlite/postgres],
`ChangeSource` [polling / postgres-notify], `stream-buffer`) but it is **not wired into `chat()`** —
so the host composes a `StreamManager`, `AgentHost` uses it, and `AgentTurnExecutor`
performs each model turn.

Mechanism:

1. `enqueue()` derives a conversation-scoped stream id from `TurnInput.id`, registers it as queued,
   and pushes the ask into `TurnQueue`; it does not mutate conversation history or execute the
   model. The returned `id` is this durable stream id, not the caller's raw key.
2. A worker resolves the chat's agent declaration, claims the stream (`queued → running`) before
   it writes anything, writes the user message plus assistant placeholder (`id = streamId`) to
   `ContextEngine`, then calls `chat()`.
3. The worker awaits `StreamManager.persist(stream, streamId)` for the full turn. Persist writes
   every chunk/status to `StreamStore`, while `chat()` commits the final assistant message to
   `ContextStore`. The worker owns execution even when every observer disconnects.
4. consumers read `manager.watch(streamId)` — replays from seq 0, then tails live. Even the first
   consumer reads via `watch()`, so a mid-turn detach loses nothing.
5. reconnect = `observe(conversation).resume()`: find the head assistant's stream and return its
   replay watcher; a conversation with no started turn returns `null`.
6. cancel = two-layer: `manager.cancel(streamId)` atomically changes only a queued/running stream;
   active same-process monitors are signalled immediately and the durable change watcher covers
   cross-process cancellation. The executor atomically claims `queued → running` before its first
   write (before the mailbox drain, sandbox acquisition and skill loading), as Codex
   starts a turn before it records its input (`core/src/tasks/regular.rs`), so a stream that is
   still `queued` holds nothing in the chain and nobody but an interrupt can end it. A cancellation
   that wins the claim race is an interrupt of a queued turn (see Interrupting a turn); one that
   lands during setup is seen when setup ends, and the turn records its input and the marker and
   never samples, as Codex records a started turn's input on every early exit
   (`core/src/session/turn.rs`, `core/src/tasks/admission.rs`); one that lands later aborts
   provider setup or the active model call. Terminal writes are conditional, so neither path can be
   overwritten by a late completion or failure. A turn that was running when it was cancelled keeps its partial answer without the hosted (provider-executed) tool parts of the step that was cut, its other unfinished tool calls end `output-error` with Codex's `aborted` (a call whose input was still streaming is dropped), and then the executor records
   Codex's `<turn_aborted>` marker as Codex's ContextualUser mode writes it: a user message with
   `INTERRUPTED_GUIDANCE` ("The user interrupted the previous turn on purpose…",
   `core/src/context/turn_aborted.rs`, chosen in `core/src/tasks/mod.rs`), not the multi-agent V2
   developer message, since the context has no developer role and a system message after the first
   is not portable across AI SDK providers. It is tagged `generic.turn_aborted` (see Session read),
   so it stays in the model's history and out of a UI's; a sub-agent interrupted through
   `interrupt_agent` gets it too. `persist` resolves only after its source has settled, so chat's
   `onEnd` has written the partial answer before the marker. The executor records it when persist's
   cancel watcher detected the cancel (`onCancelDetected`), and when setup ends on a cancelled
   stream; the interrupt records it for a lone queued question; a turn cancelled after it ended
   gets none. Archiving a session interrupts its turns the same way, as Codex's `thread/archive`
   shuts the thread down with `abort_all_tasks(TurnAbortReason::Interrupted)`
   (`core/src/session/handlers.rs:381-384`). A worker shutdown records none, as Codex's suspension
   of a turn records none.

### Interrupting a turn _(Built, #6056)_

`AgentObservation.cancel(turnId?)` (`POST /session/:sessionId/cancel` and
`…/turn/:turnId/cancel`), archive and `interrupt_agent` interrupt through one `TurnInterruption`,
Codex's `handle_task_abort`:

- **A lone queued question keeps its input.** Lone means the queue's current turn of the chat
  (`getCurrentTurn`: the active job, or else the oldest eligible queued one) is this turn, so
  nothing runs or waits ahead of it, and it is a user's `submit-message`. One admission moves its
  stream `queued → cancelled` and writes the question and the `<turn_aborted>` marker, so every
  reader sees all three or none, in Codex's order (input, marker, `TurnAborted`,
  `core/src/tasks/admission.rs` `record_pending_initial_input`). The move is a CAS on the row the
  worker's claim moves, so only one of them records the input. The next prompt then holds
  `[question, marker, next]`.
- **A turn queued behind another is dropped.** Its stream is cancelled and its job withdrawn; its
  message lived only in the job, so nothing is written. That is Codex's steer, which an interrupt
  discards and the client puts back in the composer (`tui/src/chatwidget/input_restore.rs`). A
  regenerate, an approval continuation and a mailbox wake record nothing either: their input is in
  the chain already, or stays in the MailboxStore for the next wake.
- **A running turn is cancelled, and its worker records it** on every exit: setup interrupted or
  done on a cancelled stream, and inside `chat()`. A setup that throws still fails the turn, and
  its orphan settles it: on a cancelled stream the worker records the input and the marker first,
  and on a deleted session nothing (see Delete). A cancelled turn ends its chain the same way on
  every path, setup or running (#6241): a continuation's answered approvals that never ran settle
  as failed (`output-error`, or `output-denied` for a denial) while their message is still the
  head, and only then is the `<turn_aborted>` marker written, as Codex gives an aborted call its
  output right after the call (`core/src/context_manager/normalize.rs`).
- **Cancel answers once the turn has exited**, waiting at most 10 s (Codex's shutdown bound) for it
  to stop being the queue's current turn, as Codex answers `turn/interrupt` only on `TurnAborted`
  (`app-server/src/bespoke_event_handling.rs`). Until then the session read lists the turn as
  `inProgress`. A turn that exits within the wait answers 204; one still running at the deadline
  answers 202 Accepted with `{ sessionId, turnId }` and `Location: <mount>/session/:sessionId`,
  whose `status.type` goes `active → idle` when the turn exits, since Zukhruf cannot force-abort a
  turn another worker holds as Codex does after 100 ms (`core/src/tasks/mod.rs`) (#6250).

Durability comes from **decoupling generation from consumption** through the store: the model keeps
running even if every consumer drops; chunks pile up; a reconnecting `watch()` replays them. So even
the _first_ consumer reads via `watch()`, never the raw stream.

Two complementary stores:

- **ContextStore** — the durable _chain_ (final messages). The permanent record.
- **StreamStore** — the in-flight _chunks_ + status. Only needed to survive a disconnect mid-turn;
  cleanup-able after the turn completes. Its status field
  (`queued → running → completed/failed/cancelled`) **is the turn/job state machine.**

The store is **mandatory** — the caller must provide it; no in-memory default.

## Background executor: enqueue → work → observe _(Built)_

> Implemented on pg-boss (`queue/`). All decisions below are confirmed and shipped.

### Verified substrate (what `@deepagents/context` already provides)

- `ContextEngine` can persist the user message + empty assistant placeholder when the worker starts.
  Keeping this mutation at execution time prevents queued turn N+1 from changing turn N's prompt.
- The StreamStore status field is a real job state machine: `register()` → `queued`, atomic
  `claim()` → `running`, terminal on complete/fail/cancel; `listStreamIds({status})` queries it;
  `persist()` early-returns on already-terminal (safe against double-drive of a finished turn).
  Terminal transitions update only queued/running rows, so terminal state is monotonic.
- Cancellation observation starts immediately after the execution claim, before provider setup,
  and continues through `persist()` using the same abort hook.

### Resolved executor boundaries

1. **Addressing** — each `TurnRef` carries `{chatId,userId,streamId}`; model-facing agent routing is
   separate and uses metadata-backed `AgentPath` values.
2. **Claiming** — `TurnQueue` owns delivery, heartbeat, settlement, and strict per-chat FIFO. The
   runtime's terminal stream check makes at-least-once delivery idempotent, while StreamStore's
   atomic execution claim orders worker start against cancellation.
3. **Work entry point** — `enqueue()` only registers/pushes; `work()` installs
   `AgentTurnExecutor.execute`; and `observe()` only watches existing state.

### TurnQueue port _(Built — `queue/turn-queue.ts`)_

A Zukhruf-owned port; StreamStore stays the generic turn state machine, the queue row carries the
Zukhruf addressing **and the complete UI message**. The port is **handler-shaped, not fetch-shaped**:
claiming, heartbeating, and settlement belong to the implementation (pg-boss does all three
natively; re-deriving them behind a `claim/heartbeat/complete` surface would fight the library).
On Durable Objects the port is **absorbed** (the actor invokes the handler directly).

```ts
type TurnRef = {
  streamId;
  chatId;
  userId;
} & (
  | { kind: 'message'; message; trigger }
  | { kind: 'recovery'; mode: 'handoff' | 'idempotent' }
  | { kind: 'mailbox' }
);
abstract class TurnQueue {
  push(turn: TurnRef): Promise<void>;
  consume(
    handler: (turn, { signal }) => Promise<void>,
    options: { concurrency?; onOrphaned(turn, error); onSettled(turn) },
  ): Promise<AsyncDisposable>;
  resumeParked(chatId: string): Promise<void>;
}
```

Contract: per chat at most ONE active handler, strict FIFO per chat, cross-chat concurrency;
disposing a consumer stops new claims and waits for its running handlers to exit and settle; a
crashed handler/worker surfaces once through `onOrphaned` (no retry), then the chat unblocks.
Every delivery that does not park settles exactly once through `onSettled`, after its own job is
complete (for an orphan, after `onOrphaned` resolves). A settle rejection is a consumer defect: the
queue never reports it through `onOrphaned` (the turn has settled) and never re-runs the turn or its
reconciliation; `PgBossTurnQueue` reports it as a process warning naming the turn. Work that must be
durable before the chat's next turn may start belongs in the handler, which holds the job, not in
`onSettled`, which runs after the release (see Settle follow-ups).
User submissions, regeneration, client tool output, and approval responses all arrive as AI SDK
`UIMessage` requests. `recovery` and `mailbox` are internal work, not alternate client protocols.

### pg-boss implementation _(Built — `queue/pg-boss.turn-queue.ts`)_

`new PgBossTurnQueue(boss /* borrowed */, {queue?, schema?})`, then `await queue.initialize()`, on
pg-boss v12 (all semantics live-verified):

- **Schema is explicit for custom database adapters** — pg-boss does not expose the configured
  schema through its custom-adapter interface. Callers using `fromPglite` or another custom adapter
  must pass the same `schema` to `PgBossTurnQueue`; the built-in database path is read directly.
  `initialize()` validates the queue catalog/table without creating transient probe queues.
- **A queue that exists needs no catalog write** — the turn queue, its dead-letter queue, a
  `PgBossWakeScheduler` queue and a settle queue open through `ensureQueue`
  (`queue/pg-boss.ensure-queue.ts`): it calls `createQueue` only for a queue that is missing, and
  afterwards pg-boss holds the queue's metadata. A role with no `INSERT` on `pgboss.queue` can
  therefore open a `PostgresAgentStorage` and its settle queues after another role made them; a
  queue that is still missing, such as that of a new follow-up, rejects with 42501. The PgBoss of
  that role needs `schedule: false`, because pg-boss's cron creates a queue of its own at every
  start. `ScheduledTasks.initialize()` calls `createQueue` at every start, so it needs the `INSERT`.
- **The start is `initialize()`** — the constructor checks the schema option against the PgBoss and
  reaches no database; pg-boss checks the other options when it takes them. Concurrent calls share
  one start, and one after a failure tries again. Every verb waits for the start but `bind(db)`,
  which takes pg-boss's `Db` over the caller's transaction and throws `TurnQueueNotInitializedError`
  before it: pg-boss reads a queue's metadata on its own connection, and a pool may have none left
  while the transaction holds one.
- **`key_strict_fifo` policy + `singletonKey = chatId`** — per-chat serialization is structural:
  1 active per key, unlimited queued, strict push order, failed job blocks the key.
- **Native per-key head selection** — pg-boss 12.29 considers one eligible head per key, so a
  blocked same-chat successor cannot starve ready turns from other chats. No group claim layer is
  needed.
- **`retryLimit: 0`** — the stale-turn decision in config: a crashed turn is never silently re-run
  (its bash already executed); it dead-letters instead.
- **Heartbeats are the lease** — `heartbeatSeconds` + `work()`'s automatic heartbeat; the pg-boss
  monitor fails the job of a dead worker. No hand-rolled lease.
- **DLQ worker is the crash reconciler** — consumes `<queue>-dead`, calls `onOrphaned` (runtime
  flips the orphaned stream row to `failed`), and always deletes the failed source job in `finally`.
  Projection failures remain retryable without blocking the chat's strict-FIFO key. Only after
  `onOrphaned` resolves does it complete the DLQ job and then call `onSettled`, outside the DLQ
  job's retry scope, so a settle rejection cannot reconcile the orphan again. An orphan whose
  reconciliation fails on every DLQ retry is never settled: settling would run follow-ups for a
  stream still `running`; its source job is deleted anyway, so the chat unblocks, and the failed
  DLQ job stays visible.

### Lost turns _(Built, #682)_

A queued stream's message lives only in its queue job, so a job that pg-boss retention deletes
(a `created` job past `retentionSeconds`, 14 days by default, which cannot be zero) leaves a turn
that can never run. `AgentRuntime.work()` fails such a stream, so its `watch()` and
`observe().resume()` end with the error `turn lost: its queue job was deleted before it ran`
instead of tailing forever.

- **Invariant: a queued stream gets a job only in the transaction that made it queued.** Admission
  registers (or reopens) the stream and pushes its turn together; nothing pushes a job for a stream
  later. A queued stream whose job is gone therefore stays jobless, and failing it loses nothing.
- **The question belongs to the queue.** `TurnQueue.isLost(streamId, queuedSince)` answers it.
  `PgBossTurnQueue` looks the job up by `data.streamId`: a turn-queue job in any state owns its
  turn (a parked follow-up is `cancelled`), and a dead-letter job owns it until it is completed or
  failed, since the orphan path reconciles it and a failed one never runs again (a `cancelled` one
  is mid hand-back) (#5870). `OutboxTurnQueue` checks its outbox first, as the relay
  deletes a row only after pg-boss holds its job.
- **Age gate = the queue's retention, read live from `boss.getQueue`.** pg-boss sets
  `keep_until = start_after + retentionSeconds`, and the push follows the stream's registration, so
  a stream queued for less than that window cannot have lost its job to retention. The gate also
  covers a storage whose register and push are not atomic (the test `ControlledAgentStorage`);
  Postgres and embedded storage admit in one transaction. Reading it live follows an operator who
  changes the queue's retention. Reopening a stream resets its `createdAt`, so a reopened
  continuation is gated from its reopen.
- **Compare-and-set, no error chunk.** The sweep moves a row with `updateStream` only while it is
  still `queued` with the `createdAt` it read, so concurrent sweeps on several hosts fail it once
  and a stream reopened meanwhile keeps its new turn. It appends no chunk (two sweeps would append
  twice); `watch()` emits the stored error and closes, and a late worker skips the terminal row.
- **A lost sub-agent continuation ends the child's turn for its parent.** The sweep that won the
  CAS runs the orphan path's terminal projection (`AgentControlPlane.projectTerminal`): the parent
  gets one queue-only `FINAL_ANSWER` `Agent failed: turn lost: …` and the child's `completion`
  activity records `failed`, as Codex notifies the parent of an errored child turn
  (`notify_parent_of_terminal_turn`, `core/src/agent/control/completion.rs`). A lost turn that
  never ran (a child's first task or a `followup_task`) has no message that names its
  conversation, so the sweep cannot project it (#5829).
- **A recovery turn queues its stream with its job.** Orphan cleanup re-executes a terminal
  continuation stream through a `recovery` job; `ApprovalController` reopens that stream to
  `queued` in the admission that pushes the job, so the invariant above covers recoveries too and a
  recovery whose job is lost is swept like any lost turn. Its head still records the approval
  answer that nothing will act on, so the sweep settles it as a failed continuation's
  (`output-error` with the lost-turn error) and resumes the parked turns; a cancel of a queued
  recovery settles it the same way (`approval continuation cancelled`), as only a running recovery
  settles its own (#5829).
- **Startup only, no periodic sweep.** A job is lost only after it sat runnable for a whole retention
  window with no worker serving its queue, so a loss implies a service gap, and the first `work()`
  after the gap sweeps it. `work()` resolves after the sweep, which runs once its consumer is
  registered, and rejects (disposing what it started) if the sweep fails. Starts on several hosts
  need no lock: the CAS makes them safe.
- **Out of scope.** Running streams belong to the heartbeat and dead-letter path. A lost mailbox
  wake fails its stream but is not woken again (see "Wake scheduling is not crash-reconciled"); the
  mail stays pending for the next turn.

### Settle follow-ups _(Built, #5546)_

Work owed to a conversation once one of its turns has settled: arming its sandbox's idle stop
(`SandboxIdleStop`) and each plugin's `conversationAvailable`. Each is a `SettleFollowUp`
(`runtime/turn-settlement.ts`, `{ name, run(conversation) }`), composed by type when the runtime is
built: `SandboxIdleStop` exists only when some declaration of the tree stops idle sandboxes, and
`PluginManager.settleFollowUps` yields one per plugin that implements `conversationAvailable`, named
after the plugin. No follow-up runs inline.

- **Intents before release.** The stream's terminal status is written by `@deepagents/context`'s
  `StreamManager.persist`, in its own unit. Then `TurnSettlement` records one durable intent per
  follow-up, in one admission to the turn's tree, before the turn queue releases the turn: the
  executor's handler does it for every delivery that does not park (the redelivery of a terminal
  turn included), before it returns. A process that dies after `persist` and before the intents
  leaves the job unreleased; the turn becomes an orphan, and `#onOrphaned` records the intents
  after its reconciliation, before the dead-letter worker completes. So a released turn always has
  its follow-ups recorded. The one exception is an orphan whose reconciliation fails: the
  dead-letter worker deletes its source job anyway, so the chat unblocks, and its intents wait for
  a DLQ retry whose reconciliation succeeds. `observe().cancel()` records them for a cancelled queued turn, which
  never runs. A turn whose stream is gone belongs to a deleted chat and records nothing; a parked
  turn records none, since it has not settled.
- **`complete` vs `completeEmptyWake`.** `complete(turn)` only records intents. A mailbox wake that
  found no mail has a stream nothing else ends, so `completeEmptyWake(turn)` marks it `completed` in
  the same admission that records its intents.
- **One queue per follow-up.** `AgentStorage.settleQueue(name)` opens `<turn queue>-settle-<name>`
  (20 retries, backoff up to 60 s; a job that uses them all stays `failed`), so only a process that
  has the follow-up consumes its intents, and a rolling deploy cannot poison a queue with intents
  no worker can run. `AdmissionScope.settleIntents.record` writes an intent inside the admission:
  Postgres sends it in the admission's transaction; the embedded storage writes a row to
  `zukhruf_settle_outbox`, which the outbox relay sends after the turns. The intent id is a UUIDv5
  of `['settle', name, turnId]` under the chat's namespace, so a repeated settle of one turn records
  one intent, and turns of one chat get distinct ids.
- **The handler's outcomes.** A missing chat, or a tree being deleted, is done. A newer turn that
  superseded the intent's turn is done: its own intent runs the follow-up. The intent's turn still
  holding its chat is retried. A `NonRetryableError` is reported once with `process.emitWarning`
  and done. Any other failure is retried. Follow-ups re-read durable state, so they are idempotent
  and safe to run concurrently with themselves on another host (the `conversationAvailable`
  contract says so).
- **Non-retryable errors.** `NonRetryableError` (exported; Temporal's non-retryable failure is the
  model) is recognized by a `Symbol.for('@deepagents/agent/non-retryable')` brand, not
  by `instanceof` or `name`: each subpath entry bundles its own copy of the class, and a subclass
  replaces `name`. `UnfinishedIdleTurnError` (an idle chat whose latest turn has not finished) and
  conversation scheduling's `InvalidSchedulingMetadataError` are non-retryable.
- **`onSettled` only publishes status.** The follow-ups run from the intents; a publish never
  rejects.

### Runtime API split _(Built — replaces the fused `continue()/send()`)_

```
enqueue (any short-lived process):
  enqueue({chatId,userId}, {message, trigger})
    → AgentTurnId.fromRequest(conversation, message.id)
    → stream exists? return streamId               // a resent message id queues nothing
    → manager.register(streamId)                   // stream row: 'queued' (ON CONFLICT DO NOTHING)
    → queue.push({kind: 'message', streamId, chatId, userId, message, trigger})
    → { id: streamId, stream: watch(streamId) }    // caller may watch immediately

deliver (any host process):
  runtime.deliver(communication, QueueOnly | TriggerTurn)
    → durable mailbox append before any payload-free wake is scheduled

work (long-running executor process):
  runtime.work({concurrency?}) → queue.consume(AgentTurnExecutor.execute, {onOrphaned})
  AgentTurnExecutor.execute: stream terminal? skip (cancel-while-queued)
    → mailbox.beginTurn(conversation, streamId)   // attempt-scoped cross-worker activity boundary
    → resolve chat metadata → selected declaration
    → archived tree, message turn? interrupt it as Stop would; skip
    → approval-paused head? park                   // before the claim: a parked turn stays queued
    → mailbox turn with no pending mail? empty wake
    → atomically claim stream queued → running     // before any write or drain: orders execution against cancellation
    → mailbox turns drain all; submitted questions drain the leading queue-only FIFO prefix
                                                    // a regenerate drains nothing here: its first sampling step does, or its end when it never samples
    → sandbox = sandboxes.acquire(declaration, {chatId, userId}) // per-chat: the first turn attaches or creates; later turns borrow
    → setup throws? record what the turn keeps; rethrow      // the orphan settles it: input + placeholder (a regenerate: then its waiting mail); cancelled: as below; deleted session: nothing
    → stream cancelled? record input (a regenerate: its waiting mail), settle answered approvals output-error, <turn_aborted>; skip   // setup done on a cancelled stream
    → engine.set(user(input), skills, assistant placeholder id=streamId); save()
    → monitor cancellation → chat({ toolsContext }) → AWAIT persist(preclaimed)
                                                    // worker holds the job for the whole turn
    → persist detected a cancel? settle answered approvals output-error, then <turn_aborted> after the partial answer
    → child completed or failed? idempotent queue-only FINAL_ANSWER to its direct parent  // cancelled: none
    → mailbox.endTurn(conversation, streamId)     // stale attempts cannot close a successor

observe (anywhere): AgentObservation { engine, resume(), status(streamId?), cancel(streamId?) } — never spins a sandbox.
```

**Enqueue is idempotent on a caller key, and that key is caller-supplied by necessity.** Idempotency
is only achievable by the sender: the hop between caller and enqueue is the unreliable part, so
only the party _before_ that hop can mark two arrivals as the same message. A runtime-minted id makes
dedup impossible by construction (every retry looks new). The id is any unique string (a client
message id, or `crypto.randomUUID()` absent a natural key). `AgentTurnId` then derives a stable
conversation-scoped durable id, preventing one user's equal raw key from replaying or cancelling
another conversation's stream. A `submit-message` (`POST /session/:sessionId` included) that
resends a known message id answers the existing turn's id (`202 { turnId }`) and queues nothing,
whatever the turn's status, as Codex's cloud admission answers `AdmissionOutcome::Duplicate`
(#6173). A resend with other parts is refused with `MessageIdReusedError` (`409`
`zukhruf/session-message-id-reused`) and changes nothing, as Codex never lets a
`client_user_message_id` name another submission: the admission compares the parts' SHA-256 with the
one it recorded in `AdmittedMessageStore` in the transaction that registered the turn's stream, since
the chain holds the message only once the turn has run (#6262).

**Division of labor: queue = at-least-once; runtime = exactly-once-per-turn.** The queue promises
"never lost, strict FIFO per chat, maybe delivered twice" — job ids are monotonic **UUIDv7** so the
`ORDER BY created_on, id` tiebreak follows push order (fixes FIFO ties on ms-resolution clocks
without timing hacks). Turn-level dedup lives in `AgentTurnExecutor`: it skips turns whose stream
row is terminal before touching sandbox/chain/model. The stream row never expires — unlike
queue-side dedup by retained job rows, which ends when commit-GC or retention removes the row. So
duplicates reattach, a post-completion resubmit replays the finished stream
(first input wins), and the register→push crack self-heals on retry — all backed by the store that
is already the turn's permanent state machine.

**The port contract is pinned by a behavioral test suite** in
`queue/pg-boss.turn-queue.contract.test.ts`: durability across consumers, duplicate-push safety
(at-least-once: never lost, never concurrent, never out of order), strict FIFO per chat,
cross-chat overlap, concurrency cap, orphan-exactly-once chat unblock, and dispose/backlog-pickup.
It runs against PGlite and real Docker-backed Postgres through a `Postgres` instance’s `database()` method.
The real-Postgres concurrent same-chat cases are active regressions and pass on pg-boss 12.29.0.
The suite also caught one real coupling: pg-boss fetch orders by `created_on, id`, so
same-millisecond pushes scrambled under random ids on ms-resolution clocks (PGlite) — which is why
job ids are monotonic UUIDv7.

**Identity invariant (and its tripwire).** The raw request key maps deterministically to one
conversation-scoped durable id. That durable id carries two identities: the stream ("this
execution's chunk log") and assistant message ("this chain node"). This fusion is valid **only
while a turn executes at most once** — which v1 guarantees by construction (`retryLimit: 0`, no
regenerate). Approval continuation reopens the same logical turn. The moment general re-execution
lands (regenerate / retry), the cardinality becomes 1 request : N attempts and stream + assistant
ids MUST split per attempt, with a discovery helper for resume.

**The chain mutates at execution time, not enqueue time.** The queue carries the user message until
the turn runs. Enqueue-time `engine.continue()` would be wrong twice over: a queued turn-N+1's user
message would leak into turn N's prompt, and `chat()` streams into the chain HEAD placeholder —
which must be the running turn's, not the newest enqueued one. Consequence: queued-but-unstarted
turns are invisible to `resume()` (the enqueue caller holds their `watch()` stream instead). A turn
queued behind another and cancelled before it starts never enters the chain; a lone queued question
that is stopped, cancelled or archived is recorded with its `<turn_aborted>` marker instead (see
"Interrupting a turn").

### Consequences

- **Mid-turn message contract resolved → queue.** Turn N+1 enqueued during turn N waits; strict
  FIFO per chat. Reject/interrupt remain possible later as enqueue-time policy.
- **Stale turn → mark failed.** Worker dies mid-turn: heartbeat lapses → pg-boss fails the job →
  DLQ → `onOrphaned` flips the stream row to `failed` → chat unblocks. The process-kill recovery
  path is integration-tested; automatic retry or exact resumption remains deliberately unsupported
  because it could silently re-run bash.
- **Sandbox is per-chat, named from the environment's namespace and chatId.**
  `defineSandbox(new DockerSandboxEnvironment({namespace}), {idleTimeoutMs})`; `decl.sandbox.open({chatId, userId})`
  attaches, starts or creates the chat's sandbox (TOCTOU-safe). The engine is the registry (zero
  in-memory state); the workspace FS survives across turns, workers, and restarts. A turn never
  closes it: the host holds one handle per declaration and conversation (`ConversationSandboxes`),
  turns and `host.sandbox()` borrow it, each later borrow `resume()`s it (a stopped sandbox starts
  again), a failed acquisition is forgotten so the next turn tries again, and the host closes each
  held handle when it ends. A handle can hold a connection (a Microsandbox microVM refuses every
  connect after about 107 open ones). Closing never stops or removes the sandbox, so a worker's
  shutdown leaves the chat's sandbox to the other workers; only the environment's `stop` and
  `delete` end it. The runtime calls `stop` for an idle or archived chat (see Sandbox idle stop)
  and `delete` for a deleted one (see Session delete and archive).
- The host selects the `StreamStore` and `ChangeSource` when constructing the borrowed
  `StreamManager`; the ready host neither initializes nor disposes borrowed adapters.

## Independent-thread mailbox foundation _(Built)_

The mailbox is pending **inter-agent input** for one conversation. It is not the work scheduler.
A caller supplies one durable `MailboxStore`; every operation names its target `ConversationId`
explicitly. A pending item is an `InterAgentCommunication` envelope with an author, recipient,
optional other recipients, explicit `MESSAGE | NEW_TASK | FINAL_ANSWER` type, content, metadata,
stable ID, and a `triggerTurn` bit.

`AgentRuntime.initialize()` reads the mailbox from the stack's `storage.mailboxStore`; the returned `AgentHost` exposes
`deliver(communication, mode)` as the host-facing entry point. The store contract is deliberately small: begin/end the target's active-turn boundary,
idempotent append, pending check, leading queue-only drain, and full FIFO drain. Borrowed mailbox lifetime
remains caller-owned; a stack recipe may register its storage for host-owned disposal.

The receive contract follows Codex's multi-agent contract:

1. validate and idempotently append the envelope to the target mailbox;
2. for `queue-only`, request a fallback wake only when the same mailbox transaction observed an
   active target;
3. for `trigger-turn`, push a payload-free `{kind: 'mailbox'}` wake onto `TurnQueue` only after the
   append succeeds.

Several queue-only messages can therefore accumulate while a target is idle. One later trigger
wakes exactly one normal target turn, which reads every currently pending item in FIFO order. The
runtime records each envelope as its own model-visible user history item, with the original envelope
retained in message metadata. Draining the mailbox is the consumption point.

### Mailbox versus TurnQueue

| Primitive      | Authority                                        | Operations                                         | Starts work?          |
| -------------- | ------------------------------------------------ | -------------------------------------------------- | --------------------- |
| `MailboxStore` | pending communication + active delivery boundary | begin/end, append, pending, prefix/full FIFO drain | never                 |
| `TurnQueue`    | durable execution scheduling and activity        | push, inspect activity, claim, park, settle        | yes, through a worker |

They may eventually share a physical backend, but the contracts stay separate. In particular,
mailbox payloads never enter `TurnQueue`; a mailbox `TurnRef` is only a durable wake receipt.
Strict per-chat TurnQueue FIFO guarantees at most one target turn at a time. The worker brackets that
turn with transactional mailbox begin/end calls keyed by the turn's `streamId`. Mail committed
before the matching end observes the active row; mail committed after end observes an idle target.
A stale orphan callback cannot delete a successor turn's activity row because its attempt token no
longer matches. Mail arriving while active becomes visible at the next AI SDK sampling boundary when
one exists and reserves one serialized fallback wake. If the safe boundary consumes it, the wake is
a no-op; otherwise the wake delivers it immediately after the active turn settles. Queue-only
delivery to an idle target still never schedules work.

A turn drains only after it has claimed its stream, so a turn that a worker holds, cancelled before
its claim, leaves its mail pending, and its end requests the wake that delivers it. A regenerate
drains nothing at its start, because it records no input of its own: its first sampling step drains
the leading queue-only prefix and records it in the chain before the model reads it. The chain then
holds the question, an empty answer segment, the mail and the new answer.

A regenerate can end before that step. One rule covers it (`#recordUnsampledMail`, #10518): the worker
that claimed the turn and ends it for good drains the prefix and records it in the chain after the
question, so no wake follows for that mail; in every other case the mail stays pending.

The turn is over for good, and the mail is recorded:

- **Stopped or archived during its setup.** The mail goes before the `<turn_aborted>` marker, with no
  answer segment.
- **Setup fails** (the sandbox or the skills). The mail goes after the empty answer segment, and the
  stream fails.
- **Fails between its setup and its first step** (the element catalog, the provider options,
  telemetry, building the model call). The same place as a failed setup.
- **Fails between its claim and its setup** (a store write). The mail goes at the chain's head, as the
  turn has recorded nothing yet.
- **Stopped or archived between its setup and its first step.** The stopped turn's own first step can
  still start, as a question's does, and then records the mail itself; otherwise the worker does.

The turn runs again, or no worker that holds its claim ends it, and the mail stays pending:

- **Parked behind an approval, or handed back to the queue by a stopping worker.** The turn runs
  again, and nothing wakes the chat before it.
- **Ends before its claim**: cancelled, found in an archived tree, or failed. The turn's end requests
  the wake that delivers the mail.
- **Its worker dies or loses its lease.** The orphan's end requests that wake.

A deleted session's mail is deleted with it.

### Intentional differences from Codex

- **The shell tool follows the AI SDK, not Codex.** Codex exposes `exec_command` (`cmd`, `workdir`,
  plain-text output with wall time and exit code, yield-after-10s sessions with `write_stdin`).
  Zukhruf's `bash` tool follows `@ai-sdk/tool-bash` instead (user decision, 2026-11-19), so the
  tool-parity work for the shell aligns with that package rather than with Codex.
- **Pending mail is durable.** Codex currently keeps a session-local `VecDeque` and makes mail
  durable only after consumption into rollout/history. Zukhruf enqueue and work may run in different
  processes, so `MailboxStore` persists pending envelopes and proves survival across store
  re-instantiation. A process-local queue could lose an idle target's message before any worker saw
  it.
- **Drain is consumption.** There is no claim, acknowledgement, lease, redelivery handshake, or
  consumed-state protocol. The runtime drains FIFO input, incorporates it into the model request,
  and writes the matching conversation history. If the process crashes or history persistence fails
  after the drain, that mail is lost. This is the accepted simpler failure window; callers should
  send a new communication when they need another delivery attempt. The one exception is a durable
  ID tombstone for consumed `FINAL_ANSWER` envelopes: it prevents orphan recovery from projecting
  the same terminal child result twice, but does not make ordinary mail acknowledgeable or
  redeliverable.
- **Wake scheduling is not crash-reconciled.** Delivery writes the mail and the payload-free wake it
  needs in one admission, so neither commits without the other. The wake for mail left at a turn's
  end is a second admission after the mailbox end-turn. If it fails or the process dies between the
  two, the mail remains pending but worker startup does not scan or manufacture a replacement wake.
  A later target turn or trigger can consume it. Cross-runtime sender/end-turn races may request
  more than one wake; the extra serialized wake finds no mail and completes without a model call.
- **Delivery activity is durable but not scheduling.** `MailboxStore` keeps one tiny active-recipient
  row with the active `streamId`, so enqueue and the matching turn-end have a cross-process ordering
  point and stale attempts cannot end successors. It has no watcher, subscription, execution job,
  claim, acknowledgement, or lease. `TurnQueue` remains the sole scheduling authority.
- **AI SDK history uses user messages.** Codex can emit a protocol-native `AgentMessage` carrying
  author and recipient fields. AI SDK `UIMessage` has no inter-agent role, so Zukhruf records one
  ordered user message per communication, renders a compact author/recipient header into its single
  text part, and retains the exact envelope in metadata. This preserves model visibility and durable
  replay, but the provider-visible item shape is intentionally not Codex's Rust protocol variant.
- **The safe active boundary is an AI SDK step.** `ContextEngine`'s prepare-step path drains newly
  arrived mail before the next sampling request, makes it model-visible in FIFO order, and persists
  the matching assistant/mail/assistant history split. Codex can keep the same sampling loop alive
  when mail misses the final boundary; Zukhruf uses a serialized fallback wake for a new turn
  instead. TurnQueue serialization prevents concurrent turns, and an
  already-consumed fallback becomes a payload-free no-op.
- **Identity and addressing stay separate.** `ConversationId {chatId,userId}` is the durable
  internal thread identity. `AgentPath` is the model-facing address: `/root` is the root, absolute
  paths address siblings, and relative names resolve beneath the sender. `AgentDirectory` filters
  chats by the sender's top-level `zukhrufTreeId` before matching the reserved metadata path. The
  stored chat owner is authoritative: a caller-supplied `userId` mismatch is rejected before the
  conversation can execute, be observed, be cancelled, receive host-delivered mail, or answer an
  approval. Broadcast and encrypted content remain out of scope.

## Independent-agent control plane _(Built)_

The control plane deliberately reuses declarations, `ContextStore`, mailbox storage, and TurnQueue
instead of introducing a Runner or separate thread database:

- `defineAgent({name, subagents})` requires a stable declaration name and declares which agent types
  the current agent may spawn. `AgentTurnExecutor` injects the team's collaboration tools for every
  turn; by default those are the AI SDK `spawn_agent`, `send_message`, `followup_task`,
  `wait_agent`, `interrupt_agent`, and `list_agents` tools.
- The stack recipe’s `multiAgent` field takes a `Team` (`@deepagents/team`, `packages/team/src/team.ts`), the collaboration
  capabilities a tree of agents shares; omitted, it is `Team.codex()`. A team always has `Spawning`
  (`spawn_agent`), since every other capability acts on spawned agents. `.with()` returns a team
  that also has `DirectMessaging` (`send_message`, `followup_task`), `Waiting` (`wait_agent`, within
  its `WaitBounds`) or `Supervision` (`interrupt_agent`, `list_agents`); a second tool of one name
  throws. `Team.codex({ usageHintText?, waitBounds?, maxConcurrentThreads?, exposure?, guidance?, multiAgentMode? })`
  composes all four in Codex order. Each capability writes only its own guidance sentences, so a
  role's guidance names only the team's tools. `guidance: { root?, subagent? }` rewrites a role's
  composed guidance; returning `undefined` gives that role none. The selected guidance is injected
  as a non-persisted role fragment, so forked transcript history never copies a parent's hint into
  a child. `multiAgentMode` (`'explicitRequestOnly'` by default, or `'proactive'`) selects Codex's
  `<multi_agent_mode>` text (`prompts/src/model_messages/multi_agent.rs`), which the executor
  renders as a `verbatim` fragment right after the role fragment on every root and subagent turn,
  whatever the guidance transform returns. Codex diffs this world-state section into history and
  picks proactive from reasoning effort `Ultra` or a custom hint; Zukhruf rebuilds the system
  prompt each turn, so the mode is a plain team option with no custom text.
  `usageHintText` appends guidance to `spawn_agent`. `new DirectTools(new
ToolNamespace(name))` applies a validated native OpenAI Responses namespace to all of the team's
  tools; a reserved, padded, non-ASCII, or over-64-character name throws when the `ToolNamespace`
  is built. Current upstream Codex also injects a dedicated subagent developer instruction and
  inherits the spawning turn's ready-step environment. Zukhruf does not yet expose equivalents;
  they are tracked in TODO.md.
- Collaboration tools are direct-model-only by default (`DirectTools`), matching Codex's
  `non_code_mode_only = true`. `exposure: new CodeModeTools()` exposes them through the AI SDK's
  provider-agnostic code-mode tool and removes them from the direct model surface; it takes no
  namespace.
- Direct messaging is optional. A team without `DirectMessaging`
  (`new Team(new Spawning()).with(new Supervision()).with(new Waiting())`) has no `send_message` or
  `followup_task` tool, tool caller, reserved name or guidance clause, so a plugin may own those
  names; spawning and the automatic `FINAL_ANSWER` of a child to its parent stay. This matches
  Codex's `disable_direct_message` (`codex-rs/core/src/tools/spec_plan.rs:798`), except that Codex's
  `resolve_usage_hints` still names the hidden tools, while a team's guidance names only its own.
- `runtime.initialize(options)` recursively compiles declarations by unique canonical names
  without surrounding whitespace. Each worker turn loads the chat's reserved Zukhruf metadata and
  selects the matching declaration.
- The first root execution initializes `{treeId, path: '/root', parentChatId: null,
declarationName}` in existing chat metadata. Runtime execution also records `lastTurnId`,
  allowing a queued cancellation or setup failure to remain observable before an assistant history
  head exists.
  Root initialization and latest-turn writes use the store's transactional `updateChat` updater,
  preserving concurrent host metadata. Terminal reconciliation updates only the state it observes
  under the row lock, so duplicate or stale callbacks cannot rewind a successor.
  `spawn_agent` creates a separate child chat with its own path, parent, declaration name, context
  history, stream, mailbox, and TurnQueue key. Its optional `fork_turns` string controls the initial
  history snapshot: `all` (the default) or `none`, as Codex accepts; any other value is rejected. The
  selected `agent_type` still determines the child declaration independently.
- Reserved metadata fails closed. Every non-root thread must name an existing same-user,
  same-tree parent whose canonical path is the immediate ancestor; self-parenting and skipped
  ancestors are rejected before work is queued. Persisted paths must already be canonical rather
  than being silently normalized on load.
- Collaboration tools are internal direct `tool()` adapters. `chat(..., {toolsContext})`
  supplies only the `AgentControlPlane` and the current actor (turn, thread, declaration); tools
  receive no raw stores, queue callbacks, or `AsyncLocalStorage` state.
- Every other tool, declared on the agent or contributed by a plugin, gets the turn's
  `TurnContext` (`conversation`, `treeId`, `streamId`, `agentName`, `agentPath`) as its entry in
  `toolsContext`. A tool reads it through the AI SDK's own `contextSchema`, such as
  `turnContextSchema.pick({ conversation: true })`, and `ZukhrufToolSet` refuses at compile time a
  tool whose context needs a field the turn context lacks or types differently, which would
  otherwise fail the whole turn at runtime.
- `spawn_agent` validates the selected direct subagent and derives deterministic child-chat and
  initial-turn IDs from the user, tree, and canonical path. Concurrent calls and queue retries
  therefore converge on one durable child and one initial message turn. It returns the Codex shape
  `{task_name}` where the value is the canonical `/root/...` child path, without awaiting child
  execution. The history snapshot and cloned message IDs are persisted
  deterministically before enqueue, so a queue-push gap retries the original snapshot instead of
  copying newer parent state. Forked history keeps real user messages and final assistant content
  while dropping synthetic reminders, inter-agent envelopes, reasoning, and tool traffic. Once the
  initial turn is terminal, reusing the path is rejected instead of reporting a no-op respawn as
  successful.
- `send_message` resolves a target path and stores queue-only `MESSAGE` mail. `followup_task`
  resolves the same way, rejects `/root`, stores `NEW_TASK`, and requests a serialized mailbox turn
  for the target. Both return Codex's empty success text. Mailbox wakes use the same
  conversation-scoped durable turn identity as asks, so their owner can resume or cancel them.
  Cross-runtime races may enqueue duplicate empty wake receipts; serialized execution and
  the pending-mail check make them harmless no-ops.
- `list_agents` scans only the caller's metadata-scoped tree, optionally resolves a path prefix
  relative to the caller, and combines each chat's canonical path and persisted context with the
  TurnQueue's required `idle | queued | running` activity. Its status union and strict item shape
  match Codex: each item contains only `agent_name` and `agent_status`, where status is
  `pending_init | running | interrupted | shutdown | not_found | {completed} | {errored}`. An
  unstarted child stays `pending_init`; an initialized child with a queued follow-up or unresolved
  approval is `running`. A failed or cancelled continuation reports `errored` or `interrupted`.
  `shutdown` remains a legal compatibility status even though Zukhruf has no shutdown lifecycle.
  Listing is observational and never wakes or consumes an agent.
- `wait_agent` waits only for pending mail addressed to the calling agent. It observes the durable
  mailbox without draining it, so the same mail enters the next model step. The tool returns
  the strict Codex `{message, timed_out}` shape. Host-configurable minimum, default, and maximum
  waits default to 10 seconds, 30 seconds, and 1 hour respectively. It aborts with the caller turn.
  Zukhruf has no in-turn steer channel, so steer activity is intentionally absent.
- `interrupt_agent` resolves canonical or relative paths, rejects root/self, returns the target's
  previous listed status (`not_found` for a missing target), and leaves the target reusable. It
  interrupts the child's current turn through `TurnInterruption` (see Interrupting a turn), as
  Codex's `interrupt_agent` aborts through the same `interrupt_task` as a user's interrupt
  (`core/src/session/sampling_interrupt.rs`, `core/src/tasks/mod.rs`), so a spawned task that has
  not started is recorded with the `<turn_aborted>` marker. Like Codex's `send_op`, it does not
  wait for a running turn to exit. A queued child's `completion` receipt commits in the same
  admission that cancels its turn (`TurnInterruption`), and a running child's worker records it on
  exit. The parent gets no `FINAL_ANSWER`, as Codex's `interrupt_agent` sends none
  (`core/src/tools/handlers/multi_agents_v2/interrupt_agent.rs`).
  Active work retains its strict-FIFO key until its handler exits; local handlers are signalled by
  the adapter and remote handlers observe the durable stream cancellation.
  Terminal and approval-paused targets are no-ops. This is the complete model-facing lifecycle
  surface: there are no close, shutdown, resume, or approval-as-denial tools.
- Every completed or failed non-root turn is projected to its direct parent as idempotent
  queue-only `FINAL_ANSWER` mail. A cancelled (interrupted) turn, queued or running, projects
  nothing, as Codex never notifies a parent of an interrupted child: `is_final` is false for
  `AgentStatus::Interrupted` (`core/src/agent/status.rs`), and
  `multi_agent_v2_interrupted_turn_does_not_notify_parent` pins it
  (`core/src/tools/handlers/multi_agents_tests.rs`, `openai/codex` `045a11fe2`). The parent still
  sees the child `interrupted` in `list_agents`. The envelope carries `completed | failed` status
  metadata and a deterministic ID, and SQLite retains terminal-ID tombstones after FIFO consumption, so orphan
  recovery can retry without duplicating a delivered completion. Projection reads the
  assistant messages of the terminal stream's turn, grouped as the session read groups them
  (`projectSession`), never a newer turn. Mail or a reminder inside the turn splits its answer into
  several messages; the final answer is the text of all of them in order, and the last one tells an
  approval pause. An approval pause is not terminal:
  projection waits for continuation, guaranteeing one final answer. A failed continuation
  overrides that pause and is projected immediately; a cancelled one projects nothing.
  This matches Codex (`openai/codex` `bdfd769`): `forward_child_completion_to_parent` builds the
  envelope with `trigger_turn: false`, and the parent's `inter_agent_communication` handler starts
  a turn only for trigger mail or a durable-sleep extension. **An idle parent is not woken by a
  child result in either system.** A parent that must react calls `wait_agent` inside its turn, or
  the host starts its next turn; hosts watch completion through the conversation status signal.

### Codex multi-agent parity boundary

Parity means matching Codex's model-facing collaboration contract where the same capability exists,
not copying its process-local implementation:

- **Residency (Codex V2 `reserve_spawn_slot`, `residency.rs` `is_unloadable`):**
  the team's `maxConcurrentThreads` (default 4, root included, zero rejected) caps the
  tree's resident sub-agents at N minus one; the root implicitly holds one slot and is never
  limited. A sub-agent is resident while it has a queued or running turn, trigger-turn mail waiting
  (`MailboxStore.hasPendingTriggerTurn`), or a head paused on an unsettled tool call
  (`isPausedHead`); an idle child holds nothing. Codex's execution limiter counts only running
  turns, and queued turns count zero there because Codex starts a turn at once; on pg-boss a turn
  can wait, so Zukhruf counts it at admission, and the execution cap follows (a running turn is
  resident). Every `TurnQueue.push` goes through `AgentResidency.admit`
  (`control-plane/agent-residency.ts`), which runs in one `AgentStorage.admit` unit: it lists the
  tree and counts the resident members other than the target through the unit's own parts, then
  writes the turn in the same unit, so concurrent admissions on any worker cannot overshoot and a
  session that dies mid-admission leaves nothing. A push to an already-resident target is admitted
  without counting. The unit holds: `spawn_agent` (child chat, forked history, spawn activity
  receipt, initial stream, job; refused with `collab spawn failed: agent thread limit reached` and
  nothing written; a retry of a child whose initial turn is still scheduled returns its path and
  writes nothing), `followup_task` and host `deliver` of trigger mail (mail, wake stream, job;
  refused with `collab tool failed: agent thread limit reached` / `AgentThreadLimitError`), host
  `enqueue` on a sub-agent (`AgentThreadLimitError`, HTTP 429), the mailbox wakes (end-of-turn and
  the queue-only fallback during an active turn, which is skipped when the recipient has no slot:
  Codex queue-only mail starts no turn), and both approval-recovery pushes (their paused head makes
  the target resident). `send_message` mail is always accepted. Conversation status is published
  after the unit commits. Unloading idle children is not built. Both default hints end with Codex's sentence: "There are N available concurrency slots,
  meaning that up to N agents can be active at once, including you." The worker pool
  (`work({concurrency})`, default 1) is a separate host knob: Codex has no pool, so a host that
  wants N agents active must size the pool itself.
- **Intentional Zukhruf divergences:** a spawn selects a declared `agent_type`; path segments use
  Zukhruf's persisted-name rules; `wait_agent` is always present and has no steer channel; queue-only
  mail that misses the final sampling boundary schedules a serialized fallback turn; interrupted
  children project one idempotent terminal result.
- **Zukhruf advantages to preserve:** durable cross-runtime mailbox delivery, durable whole-tree
  identity and listing, deterministic terminal tombstones, and queue-backed wait/interrupt/follow-up
  behavior.
- **Parity work:** current spawn context inheritance.
- **Production hardening:** unloading idle children, startup orphan reconciliation,
  external-Postgres multi-worker evidence, sandbox reclamation, queued observer visibility, and
  blocking CI.

The checked and ordered work lives in TODO.md. Capability differences are not bugs unless they
contradict this boundary or a shipped contract.

### Approval-resume _(Built)_

A `needsApproval` tool call ends the agent loop mid-answer (SDK-native — probe-verified through
`agent()`/`chat()` with ZERO context-package changes). **The pause is pure data**: the assistant
message commits with an `approval-requested` tool part (chain head) and the stream goes terminal —
nothing is in-flight, so the pause survives crashes/restarts for free.

AI SDK React owns the client transition. `addToolApprovalResponse()` updates the last assistant
message to `approval-responded`; `lastAssistantMessageIsCompleteWithApprovalResponses()` can be
used as `sendAutomaticallyWhen`, which submits that complete assistant message through the normal
`{message, trigger: 'submit-message'}` transport. Zukhruf has no separate approve/deny API or
approval queue job. On continuation **the AI SDK itself executes an approved tool**
(`output-available`, real output), while denial settles as `output-denied` and never executes it.
Note: `reopenStream` wipes the prior chunk log (FK cascade) — each segment is a fresh streaming
surface; full history lives in the chain, which is the source of truth anyway.

- **Mid-approval user messages: QUEUE BEHIND** _(decided, built)_. The FIFO alone can't enforce
  this (the paused turn's job completed, so the key unblocks), so gated turns **park**:
  `AgentTurnExecutor` sees a pending tool part at the chain head and calls `context.park()` — before
  touching the chain or sandbox.
- **Parking = park-as-cancelled** _(built; contract-tested)_: `park()` self-cancels the claimed job
  (clean, no worker errors); cancelled jobs don't block the key, so the assistant-message
  continuation runs. `resumeParked(chatId)` revives parked jobs with their original `created_on` —
  FIFO order reassembles for free. No polling, no new storage. `park`/`resumeParked` are port
  surface now (`ConsumeContext.park`, `TurnQueue.resumeParked`), pinned by two contract tests
  (no redelivery until revival + original order; recovery outranks revived turns). A queued
  recovery defers `resumeParked` to its settlement; a `cancel` that deletes the recovery while it
  is still queued resumes the chat's parked turns in its place (#1450), and a recovery a worker
  claimed first resumes them when it settles.
- **Disambiguation**: parked turn = job `cancelled` + stream row `queued`; user-cancelled turn =
  stream row `cancelled` (its job is also `cancelled`). `resumeParked` revives **every** cancelled
  job for the chat without inspecting stream rows — a revived user-cancelled turn is harmless because
  `AgentTurnExecutor`'s terminal-stream check skips it before touching the chain/sandbox. The
  StreamStore remains the turn state machine; job state is transport detail.
- **Parked-turn durability — no TTL needed** _(Built)_. Earlier this section required auto-deny
  before production, because a parked (cancelled) job sat on pg-boss's `deleteAfterSeconds` clock
  (default 7d) and an unanswered approval would wedge then silently lose the parked line. Resolved
  structurally instead: the turns queue is created with **`deleteAfterSeconds: 0`** (pg-boss never
  time-deletes a terminal job), so a parked turn awaits its approval indefinitely with zero loss.
  Table growth is avoided by **commit-driven GC** — `consume` deletes a job the moment its turn runs
  and commits to the chain (`pg-boss.turn-queue.ts`), so completed jobs don't accumulate while parked
  jobs are kept until their approval resolves. No auto-deny, no store, no data loss, survives
  restarts (the pause is durable chain data). Pinned by `pg-boss.turn-queue.retention.test.ts`
  (config, commit-GC no-accumulation, parked-survives-maintenance-then-revives, and a real-time
  load-bearing proof — a control job with `deleteAfterSeconds: 1` is deleted by retention while the
  parked turn survives, polled via `waitFor`) plus the runtime approval scenarios
  (pause/assistant continuation/queue-behind/cancel-while-queued all leave no jobs behind).
  (`retentionSeconds`, which governs still-`created` jobs, cannot be zero. A sufficiently deep or
  blocked backlog can still outlive its 14-day default; `work()` then fails that turn's stream, see
  "Lost turns". A gated follow-up becomes `cancelled`, not
  `created`, and `resumeParked` restarts its retention window from the revival, which pg-boss
  `resume` does not, so a turn parked past its retention is not deleted before a worker fetches it
  (#5365, `pg-boss.turn-queue.retention.integration.test.ts` on real Postgres).)
- **Tool surface**: `defineTool` preserves the AI SDK's `tool()` inference and adds the optional
  `recovery: 'idempotent'` contract; `AgentDeclaration.tools` merges over sandbox tools in
  `agent()`. Sandbox-bound approval tools (e.g. approve-before-bash) remain deferred — they need
  per-turn tool factories. Regenerate (attempt-level identity split, branches-as-attempts) stays
  deferred — see TODO.md.
- **Still Open here**: an abandoned approval keeps its parked job forever (bounded by abandoned
  gated chats; folds into the per-chat GC item, not a time TTL); cancel-of-paused-turn semantics
  (paused stream is terminal, cancel no-ops — semantically it should probably mean deny).
- **Recoverable handoff**: the assistant-message job owns response persistence, stream reopening,
  direct resumption, and parked-turn revival. A worker crash after `approval-responded` but before
  direct resumption is detected from durable state and schedules an internal `recovery` job.
  Continuation completion always reconciles parked turns. The regression suite covers sibling
  approvals, mixed concurrent decisions, worker crashes, queue/revival failure, and child terminal
  projection.
- **Idempotent continuation crash recovery**: when every approved tool in the continuation declares
  `recovery: 'idempotent'`, orphan cleanup reopens the failed stream and schedules one recovery
  attempt. The SDK reuses the persisted `toolCallId`, so the tool can pass it to its provider as the
  idempotency key and recover the original result without repeating the external effect.
- **Failed or cancelled continuation recovery**: non-opted-in continuations, cancelled
  continuations, and a failed recovery attempt settle approved `approval-responded` parts to
  `output-error`, preserve denied siblings as `output-denied`, report the terminal result, and
  resume parked turns. The same class-owned transition runs after persistence, during
  already-terminal replay, and from orphan cleanup. Later asks therefore do not inherit a phantom
  approval gate, even when terminal projection itself must be retried.

## Conversation-scheduling plugin: one-shot wakes and model-facing tools _(Built)_

Timed scheduling has three separate owners. Keeping them separate prevents a clock adapter from
becoming a second turn queue or a prompt store:

```text
conversationScheduling() plugin
├─ CronCreate / CronList / CronDelete ─┐
│                                      ├─ ConversationScheduler ─→ WakeScheduler
└─ ScheduleWakeup ─────────────────────┘                              │
                                                                    └─ timed wake
                                                                       → scheduled message
                                                                       → TurnQueue
```

- **`WakeScheduler`** is host infrastructure. It durably delivers an opaque one-shot wake at or
  after a requested time. It knows no prompts, conversations, cron expressions, recurrence, or
  model tools.
- **`ConversationScheduler`** is private plugin application logic. It owns conversation-scoped
  definitions, cron calculation, dynamic-wake replacement, expiry, and conversion of a fired
  occurrence into a normal Zukhruf message turn.
- **`conversationScheduling()`** is the model-facing capability bundle. Its tools bind implicitly
  to the calling agent's current conversation and are injected into root and child agents only when
  the plugin is installed. The model never sees the raw `WakeScheduler`.

The portable one-shot port is intentionally smaller than cron:

```ts
interface Wake<T extends object> {
  id: string;
  runAt: Date;
  data: T;
}

abstract class WakeScheduler<T extends object> {
  abstract schedule(wake: Wake<T>): Promise<void>;
  abstract cancel(id: string): Promise<void>;
  abstract consume(
    handler: (wake: Wake<T>) => Promise<void>,
  ): Promise<AsyncDisposable>;
}
```

Scheduling the same `id` and content is idempotent. Delivery is at-least-once: resolving the handler
acknowledges the wake, while failure leaves it retryable. `cancel` is idempotent, but a wake already
claimed may still call its handler. The handler must therefore reload authoritative application
state before acting. The Node/Postgres adapter is `PgBossWakeScheduler` over pg-boss `sendAfter()`;
it uses a dedicated queue and the public pg-boss API, not `node-cron`, custom SQL, or pg-boss's cron
timekeeper. A Durable Object adapter can absorb the same one-shot contract with alarms later.

The Node host initializes the adapter explicitly and passes it into the plugin; the pg-boss
instance, stable agent-tree queue name, and configured timezone remain host-owned choices. Replicas
of one agent tree share a queue; different trees use different queues:

```ts
import { PgBossWakeScheduler } from '@deepagents/agent';
import {
  type SchedulingWake,
  conversationScheduling,
  conversationSchedulingCapabilities,
} from '@deepagents/agent/conversation-scheduling';

const wakes = new PgBossWakeScheduler<SchedulingWake>(boss, {
  queue: 'zukhruf-wakes-research-agent',
});
await wakes.initialize();
const scheduling = conversationScheduling();
const root = defineAgent({
  // model, sandbox, instructions, ...
  plugins: [scheduling],
});
const stack = defineStack(async () => ({
  storage,
  clock: globalThis,
  bindings: [
    conversationSchedulingCapabilities.scheduler.bind(wakes),
    conversationSchedulingCapabilities.timezone.bind('UTC'),
    conversationSchedulingCapabilities.clock.bind(globalThis),
  ],
}));
const runtime = new AgentRuntime(root);
await using host = await runtime.initialize(stack);
await using worker = await host.work();
```

### Claude-compatible tool contract

The fixed-schedule tools keep Claude Code's exact names and meaningful result shapes. Zukhruf omits
Claude's host-specific `durable` flag: every definition is durable and conversation-scoped.

```text
CronCreate({cron, prompt, recurring?})
  → {id, humanSchedule, nextRunAt, timezone, recurring, warning?}

CronList({})
  → {jobs: [{id, cron, humanSchedule, nextRunAt, timezone, prompt, recurring?}]}

CronDelete({id})
  → {id}

ScheduleWakeup({delaySeconds, reason, prompt} | {stop: true})
  → {scheduledFor, clampedDelaySeconds, wasClamped, stopped?, cancelledWakeups?}
```

- `CronCreate` accepts a standard five-field cron expression in the host-configured IANA timezone.
  It returns the exact next occurrence and timezone; immediate execution is not part of this tool.
  A one-shot whose next occurrence is in a later local calendar year also returns an explicit
  warning. `recurring` defaults to `true`; `false` fires once and deletes the definition. A
  conversation may own at most 50 cron definitions. Recurring definitions expire after seven days,
  after their final due occurrence.
- `CronList` and `CronDelete` can see or mutate only the calling conversation's definitions. Public
  cron IDs are deterministic UUIDs derived from the conversation and create operation; internal
  wake and turn IDs additionally derive from the definition generation and intended fire time.
- `ScheduleWakeup` requires `delaySeconds`, `reason`, and `prompt` unless `stop` is `true`. The delay
  must be 60–3600 seconds; valid fractional delays are rounded to a whole second. Each call replaces
  the current conversation's previous dynamic wake. `stop: true` removes only that dynamic wake;
  fixed cron definitions remain active. `reason` explains the timing decision but is not injected
  into the later prompt.
- Fixed and dynamic tools share the one-shot substrate. Cron recurrence is application behavior:
  after one occurrence is durably handled, the coordinator calculates and arms the next one. No
  recurrence exists in `WakeScheduler`.

The host supplies an explicit IANA timezone; the resolved timezone is persisted with each cron
definition so later host configuration changes do not reinterpret existing schedules. Cron syntax
and occurrences come from the already-used `cron-parser`; a dedicated formatter supplies the full
`humanSchedule` contract rather than a partial home-grown formatter. The initial implementation has
no hidden jitter. It fires at the calculated minute subject to worker polling delay.

### Durable state and firing

`ContextStore` chat metadata is the source of truth, under `metadata.zukhruf.scheduling`. It stores
cron definitions and at most one dynamic wake for that conversation. The existing atomic
`ContextStore.updateChat` operation serializes concurrent create/delete/replace/claim transitions
across processes. Wake jobs are durable delivery receipts, never the permanent definition store.

Creation and dynamic replacement insert their deterministic wake before publishing its definition
as active metadata. A recurring handler inserts its successor, then atomically moves the due
occurrence into a metadata-resident dispatch while advancing the active definition. The dispatch is
cleared only after deterministic enqueue succeeds, so a crash resumes it without reopening the
delete/claim race. Therefore a failed insert leaves the previous authoritative state retryable; an
inserted-but-unpublished wake reloads metadata and no-ops. Deletion removes or supersedes metadata
before best-effort wake cancellation. The plugin's running-phase `work()` starts the wake consumer inside
the runtime's combined lifecycle without scanning conversations. A stale, cancelled, duplicated, or racing
wake becomes a no-op when its definition generation or intended time no longer matches.

A due occurrence remains scheduling metadata while its conversation is running, queued, or paused
for approval. After the final waiting turn settles, the coordinator materializes exactly one
catch-up occurrence through the generic plugin enqueue path as an ordinary FIFO message turn with
`message.metadata.zukhruf.origin: 'scheduled'`. Scheduled provenance is durable and available to later authorization or
telemetry policy; origin is not accepted from the public HTTP session input. The TurnQueue remains
the only execution serializer: scheduled message turns never enter an active model turn, already-waiting
ordinary work runs first, and ordinary work arriving after materialization cannot overtake it.

Wake delivery, settlement catch-up, coordinator retries, and duplicate TurnQueue receipts are
at-least-once. The deterministic occurrence turn id plus the StreamStore terminal check makes model
execution idempotent. A busy window or downtime produces at most one catch-up occurrence, then
advances to the next future match; it never expands every missed tick into a prompt backlog. Deleting a
definition or stopping a dynamic wake prevents future occurrences but does not cancel a scheduled
message turn already enqueued or running. Normal turn cancellation remains a separate operation.

The future `/loop` feature is deliberately **not** part of this design slice. It is a skill—an
instruction layer that teaches the model how to compose `CronCreate` for fixed cadence and
`ScheduleWakeup` for self-paced cadence. It adds no new scheduler primitive. Slash-command parsing,
default loop prompts, and loop-specific UI remain future host behavior.

The ordered implementation work and crash-boundary proofs live in `SCHEDULING_PLAN.md`.

## Runtime plugin instances and transport projections _(Built)_

The root Zukhruf entry point is transport-neutral. A runtime plugin definition returns its typed
operation surface from `initialize(host)`, its running phase:

```ts
interface TracePlugin {
  readonly traces: AgentTraceReader;
}

const traceTelemetry: AgentPluginDefinition<TracePlugin> = {
  name: 'trace-telemetry',
  create: () => ({ initialize: async () => ({ traces: reader }) }),
};
```

- `AgentHost.plugin(definition)` returns the running phase that `initialize(host)` returned for
  that exact definition object. It fails when the definition does not belong to the runtime or its
  `initialize()` returned nothing. Core needs no second capability or
  projection registry.
- Core knows neither Hono nor gRPC. The plugin instance exposes transport-neutral operations, not
  protocol metadata, routes, serializers, or authentication policy.
- The `@deepagents/agent/http` transport plugin owns Hono, authentication, SSE,
  built-in session routes, the user-scoped owner notification stream `GET /events`, and discovery.
  `projectHttp(definition, project)` resolves the installed instance and explicitly adapts it into
  HTTP-owned `publicRoutes`, `authenticatedRoutes`, capability paths, and optional event sources.
- `http(runtime, ...projections)` mounts built-in and projected routes at the host-selected Hono
  path. Discovery advertises the built-in capabilities `history`, `chat`, `events`, `archive`,
  `unarchive`, `delete` and `title`; the four session actions share the session collection path
  `/session`, to which a client appends `/:id/archive`, `/:id/unarchive`, `/:id` (DELETE) or
  `/:id/title`, as `uploads` does. It rejects relative paths and duplicate capability names, the
  built-in names included, mounts public routes before its authentication boundary, and mounts
  authenticated routes after it so handlers use the trusted `userId` from Hono context.
- A future `@deepagents/agent/grpc` entry point can accept the same plugin definition
  and adapt its installed instance into services, interceptors, and streams. Core does not derive
  REST or RPC semantics from arbitrary TypeScript methods.
- Each plugin may independently contribute one AI SDK telemetry integration per turn through
  `telemetry(context)`; agent declarations configure policy, not integrations.
  `@deepagents/agent/opentelemetry` is that plugin for a host-owned OpenTelemetry
  `TracerProvider`; the DevTool's `fileTelemetry()` runs it on a provider that appends JSONL.
- `PluginManager` owns plugin instances, ordered root configuration, lookup, telemetry, and
  lifecycle dispatch. It coordinates `PluginBindings` for capability validation and scoped
  access, `PluginToolComposition` for tools, `PluginContextComposition` for context namespaces,
  `PluginSkillComposition` for skill catalogs and per-agent selection, and
  `PluginAgentComposition` for contributed agents, provenance, and the combined declaration
  registry. Agent and skill loaders stay private to their composition modules.
  `AgentRuntime.initialize()` constructs the host and composes static contributions before
  initializing plugins. The returned `AgentHost` owns conversation execution and stack resources.
  Plugin workers join the queue worker's disposal scope, preserving cleanup and error order.
- Plugin `create()` remains synchronous and returns only static contributions (tools, agents,
  skills, runtime context, telemetry, `configure`), since the runtime composes the declarations from
  them before the host exists; `host.info` is computed on each read, so it also lists the tools
  `initialize(host)` returns. Its asynchronous `initialize(host)` returns the running phase, an
  `AgentPluginInitialization`: discovered `tools`, `work()`,
  `conversationAvailable(conversation)`, `conversationDeleting(conversation)`, the plugin's
  control surface, and an optional
  `Symbol.asyncDispose` method. Anything that needs the host is built there, so no plugin holds a
  host that is not yet set. `PluginManager` keeps the running phases, starts their workers and
  yields one settle follow-up per plugin with `conversationAvailable` (see Settle follow-ups). A
  plugin's `conversationDeleting` failures do not stop the other plugins'; they reject together as
  one plain `AggregateError` whose `errors` hold the causes. The runtime
  validates those tools against static plugin tools, runtime tools, and every agent's tools
  before starting a worker. Failed initialization disposes all acquired contributions.
- `PluginToolComposition` owns shared tool names, owner diagnostics, and composition. Each
  contribution is checked before the next plugin runs; `compose()` validates agent-local names
  and returns a snapshot. `PluginManager` publishes each snapshot after validation succeeds.
  Different agents may reuse local tool names. These checks run during construction for static
  tools and during initialization for discovered tools.
- `defineStack(async (resources) => options)` is an explicit infrastructure recipe. It returns
  `{ storage, clock, multiAgent?, bindings?, conversationStatusChanges?, conversationDataCleanup? }`.
  `clock` (`{ Date: { now(): number } }`) is required: a host gives `globalThis`, a test its own
  clock. Automatic compaction reads it for the age of the prompt cache. `storage` is an
  `AgentStorage` (`storage/agent-storage.ts`): `store`, `streams`, `queue` and `mailboxStore` on
  one database, `sandboxIdleWakes` (a `PgBossWakeScheduler` on `${turn queue}-sandbox-idle`, polled
  every 0.5 s, for the sandbox idle stop), `settleQueue(name)` (one follow-up's settle intents, see
  Settle follow-ups), plus `admit(tree, work)`, which runs `work` with every part that
  `AdmissionScope` (`storage/agent-storage.ts`) names bound to one unit while no other admission to
  the tree runs. `initialize()` starts a storage: `RuntimeHost.initialize` awaits it before the
  plugins. `admit`, `settleQueue` and every verb of `queue` and `sandboxIdleWakes` wait for it
  themselves (`storage/storage-queues.ts`, `OutboxTurnQueue`). The start opens the queues with their
  `initialize`, which does not wait, and drains the outbox through the relay, so it never waits for
  itself. Concurrent calls share one start, and one after a failure tries again.
  `new PostgresAgentStorage({ database, boss, queue?, pool | changeSource })` runs no query; the
  host's `PostgresDatabase` names the schema. Its `initialize()` throws
  `AgentStorageDatabaseMismatchError`, before it makes any table, when `current_database()` or
  `pg_control_system().system_identifier` differ between `database` and `boss.getDb()`, or between
  `database` and `pool`; its `part` names which one. A host's own `changeSource` has only
  `subscribe`, so nothing checks it. Then it makes the stores' tables fit (or only checks them, with
  a `SchemaDriftError`, when the host built the database with `migrate: false`) and creates the turn
  queue and the sandbox idle wake queue when they are missing. It admits in one transaction under `pg_advisory_xact_lock` of
  `hashtextextended` over `zukhruf:agent-tree:` and the JSON of `[schema, userId, treeId]`, so a
  session that dies mid-admission leaves nothing. It borrows the database, the pool and PgBoss and is
  `AsyncDisposable` only for the `PostgresNotifyChangeSource` it builds on `pool` when no
  `changeSource` is given. Every turn push admits through it (see Residency in the parity section).
  `new EmbeddedAgentStorage({ directory, queue? })` takes the directory, opens its files and starts
  nothing; its `initialize()` makes the tables, starts pg-boss and creates the same two queues. It
  owns its parts for one process: the context, stream and mailbox stores and a
  `zukhruf_turn_outbox` table on one SQLite connection (`zukhruf.sqlite`), and pg-boss on PGlite
  (`zukhruf.queue`). Its `admit` is one `BEGIN IMMEDIATE` on that connection; the scope's stores are
  the raw SQLite stores and its `queue.push` inserts an outbox row (`getTurnActivity` reports
  `queued` while one waits). Every call through the storage's own parts takes turns with admissions
  on the connection (`SqliteAdmissionGate`), because a statement run during an open transaction
  belongs to it; a call from inside its own admission rejects with `AdmissionScopeError` instead of
  waiting for itself. Admissions therefore run one at a time across trees (SQLite has one writer).
  After the commit `OutboxRelay` pushes each row with `PgBossTurnQueue.pushAs(outbox job id, turn)`
  and then deletes it; `initialize()` drains leftovers, so a crash between the commit and the push
  loses nothing and one between the push and the delete re-pushes the same job id, which pg-boss
  skips while it holds that job. `storage.queue.push` goes through the outbox too, so a chat's turns
  reach pg-boss in push order. A relay push that fails keeps its row for the next drain and, like
  pg-boss's own `error` events, is reported with `process.emitWarning`. The storage holds a
  `FileLock` (`@zukhruf/fs`) on `zukhruf.lock` from its constructor on, a lock the kernel frees when
  its holder dies, so the constructor of a second storage on the directory, in any process, throws
  `EmbeddedAgentStorageInUseError` until the first is disposed. A damaged `zukhruf.queue` makes
  `initialize()` reject with PGlite's own error, and the disposal still resolves. The native
  `AsyncDisposableStack` passed to the recipe owns registered resources. Constructing
  `new AgentRuntime(root)` acquires nothing; each `runtime.initialize(stack)` creates one ready
  host and rolls back failed startup. Shared adapters returned without registering them in the scope
  remain caller-owned.
- `await using host = await runtime.initialize(stack)` owns workers and plugin
  resources. `await using worker = await host.work()` controls worker lifetime independently.
  Host shutdown waits for pending worker startup. All workers drain active handlers before
  closing plugins and registered adapters; the outer owner shuts down shared infrastructure.
  A stopped worker leaves its host usable.
- `@deepagents/agent/mcp` supplies `mcp({name, connect})`. The caller provides an
  AI SDK `MCPClient` factory; the plugin discovers all tools once per host and closes the
  client on discovery failure, later initialization failure, or host disposal. Browser,
  transport, and authentication configuration stay with the caller. This is a startup snapshot;
  changes to the server's tool catalog require a new initialized host.
- The model sees each MCP tool as `mcp__<server>__<tool>`, ported from Codex
  (`codex-rs/codex-mcp/src/tools.rs` `normalize_tools_for_model_with_prefix`): characters outside
  `[A-Za-z0-9_]` become `_`; a name over 128 characters, or one that several tools sanitize to,
  gets a `_<12 hex of sha1>` suffix of the raw server and tool identity, so the names are the same
  in every process. The MCP call still sends the tool's own name. The old raw names are gone.
  One plugin is one server, so Codex's namespace suffix for two servers that sanitize alike
  (`my-server`, `my_server`) is not ported: their tools of the same name conflict at composition.
- MCP timeouts are Codex's (`codex-rs/codex-mcp/src/rmcp_client.rs` `DEFAULT_STARTUP_TIMEOUT` 30 s,
  `DEFAULT_TOOL_TIMEOUT` 300 s; per-server fallback in `connection_manager.rs`), in ms per this
  repo: `connectTimeoutMs` and `toolTimeoutMs`. Connecting and listing tools each get
  `AbortSignal.timeout(connectTimeoutMs)`; `connect` receives that signal, and the plugin also
  races it, closing a client a factory delivers late. Every mcp() server is what Codex calls
  `required` (startup failure already failed initialization), so a startup timeout rejects
  initialization with Codex's required-server text (`connection_manager/required.rs`). Each call
  runs on `AbortSignal.any([turn, AbortSignal.timeout(toolTimeoutMs)])`; when only the deadline
  fired, the tool returns `CallToolResult::from_error_text` of Codex's `tool call error: …
timed out awaiting tools/call after <d>` (`core/src/mcp_tool_call.rs`) with `isError: true`.
  A turn cancel rethrows as before. Any other failed call (a transport error, a JSON-RPC error)
  returns ``tool call error: tool call failed for `<server>/<tool>` `` with anyhow's `Caused by:`
  chain of the error and its causes, so the turn goes on.
- The model reads an MCP result as Codex renders it (`core/src/tools/context.rs`
  `McpToolOutput::response_payload`, `protocol/src/models.rs` `as_function_call_output_payload`):
  `Wall time: <s, 4 decimals> seconds\nOutput:` from execute's measured duration, then the
  serialized `structuredContent` when present (one text), else the header as the first item before
  the content items. `isError` becomes the AI SDK's `error-text`; the SDK has no error variant of
  `content`, so an error result with an image stays `content`. An audio block becomes a `file`
  part of Codex's data URL (`protocol/src/models/mcp_content.rs`: `data` kept when it already
  starts with `data:`, else `data:<mimeType or application/octet-stream>;base64,<data>`), which
  the AI SDK splits into the URL's media type and base64 payload; OpenAI Responses sends it as an
  `input_file`, Google as `functionResponse.parts[].inlineData`. An audio block without string
  `data` stays its JSON text, as in Codex. The budget is Codex's for every
  bundled model, 10,000 tokens (`models-manager/models.json`) plus `with_serialization_allowance`'s
  20%: 12,000 tokens at Codex's 4 bytes per token. Over it, text keeps half the bytes from each end
  around `…<n> tokens truncated…` (`utils/string/src/truncate.rs` `plan_token_truncation`); items
  spend the budget in order, later text items become `[omitted <n> text items ...]`, images stay
  (`utils/output-truncation/src/lib.rs`). The tool's output stores the raw result plus
  `wallTimeMs`, and `toModelOutput` derives the rest, so a later turn replays the same text. This
  is Codex's head-and-tail cut, a different rule from the sandbox bash tool's head-only limit.

## Sandbox idle stop _(Built, #5132)_

A chat's sandbox outlives every turn, worker and restart (see Consequences in the executor
section), so something must end the compute of a chat nobody uses. The runtime **stops** it once the
chat has been idle for its idle time, and never removes it: a stop keeps the sandbox and its files,
and the next turn's `resume()` (or `open()` on a worker that holds no handle) starts it again.
Only deleting the session removes it (see Session delete and archive).
`runtime/sandbox-idle-stop.ts` (`SandboxIdleStop`) owns it.

- **The idle time is the declaration's, and none while the chat is archived.** `defineSandbox` on a
  `StoppableSandboxEnvironment` (Docker, Apple container, microsandbox) requires
  `idleTimeoutMs: number | false`: a non-negative safe integer (`0` stops as soon as the chat is
  idle) or `false` (never stop an idle chat's sandbox), else `RangeError`. There is no package
  default. An environment without `stop` (virtual, Daytona) refuses it (`idleTimeoutMs?: never`);
  Daytona bounds idle cost with its own `lifecyclePolicy`. It is per declaration, not an environment
  option, because only the runtime acts on it. An archived chat's idle time is `0` whatever its
  declaration says, `false` included (see Archive below).
- **Idle** means `conversationStatusOf` is not `active`: no turn queued or running, and the chain
  head waits on no approval or client input. A failed latest turn (`systemError`) is idle.
- **Arm.** `SandboxIdleStop` is a settle follow-up (see Settle follow-ups): its `run(chat)` runs
  from the settle intent every settled turn records, sub-agents included, at least once, and does
  its reads and its schedule inside the chat's tree admission. When the
  chat's sandbox can stop, its idle time is a number and the chat is idle, it schedules a wake on
  `storage.sandboxIdleWakes` (a `PgBossWakeScheduler` on `<turn queue>-sandbox-idle`, polled every
  0.5 s) at the latest turn's `finishedAt` plus the idle time. The wake id is a UUIDv5 of
  `['sandbox-idle', turnId, scheduledFor]` under the chat's namespace, so a re-arm of the same turn
  is idempotent. An idle chat whose latest turn has not finished throws the non-retryable
  `UnfinishedIdleTurnError`; any other arm failure is retried from the intent. The runtime has an
  idle stop, and its workers consume both queues, only when some declaration of the tree has a
  sandbox that can stop.
- **Cancel.** `AgentTurnExecutor` calls `cancel(thread)` just before the next turn records itself as
  the latest; it derives the previous wake's id from that turn's `finishedAt` and the thread's idle
  time. A failed cancel is a process warning and never fails the turn.
- **The last use.** `AdmissionScope.sandboxUses` (`SandboxUseStore`, table `zukhruf_sandbox_uses`)
  keeps one row per chat: when a plugin last borrowed its sandbox outside a turn, and the chat's
  latest turn then (`null` before the first). The time is the store's: `clock_timestamp()` of the
  Postgres server, read under the tree's lock, and the process's own clock on the embedded storage. A
  later use never moves it back. A turn's end is not written there, since its stream holds
  `finishedAt`. Deleting the session removes the row.
- **Plugin borrows.** `host.sandbox(conversation)` outside a turn can start the sandbox, so it goes
  through `SandboxIdleStop.borrow`. While the chat is idle, that records the use before it acquires
  the sandbox, so an earlier stop that fires during the acquire stops nothing, as long as the open
  takes less than `idleTimeoutMs`: one that falls due later than that, before a slower open ends, can
  still stop the sandbox, and the borrower's first command can fail. In the same
  transaction it arms a wake through `AdmissionScope.sandboxIdleWakes`, due at the recorded time plus
  `idleTimeoutMs` plus an hour, which stops the sandbox when the borrow's process dies before it arms
  the next one. The hour is for the open, so that this wake does not stop a sandbox that opens slower
  than `idleTimeoutMs`; it is also how long a turn queue lets a turn run by default
  (`expireInSeconds`), the open of its sandbox included. Once the sandbox is open the borrow records
  the use again and, in the same admission, arms a wake at that time plus `idleTimeoutMs`, keyed on
  the latest turn: the window starts when the sandbox starts, if that is later (eve's rule). The
  borrower uses the sandbox after the arm, so an archived chat's borrow gets the declaration's idle
  time too, and with `false` nothing is recorded and nothing stops it. A borrow cancels no wake: the
  latest turn's, an earlier borrow's and its own first one each find the later facts when they fire
  (#5471). A failure of either step is a process warning and does not fail the borrow, except that a
  session being deleted, or deleted, rejects it with `ConversationNotFoundError`: at the first
  record nothing has opened, and at the second the borrow closes the handle and removes the sandbox
  with `environment.delete` before it rejects (see Residual race under Session delete and archive);
  when that removal fails, the borrow rejects with the removal's own failure.
  While the chat is active a borrow records and arms nothing, since the settle of its turn arms the
  stop, and the status it reads before the admission spares it the wait for the tree's lock.
- **What no stop covers.** A borrow made while the chat is active has no stop for its own death. When
  its open outlasts the running turn, its settle and its stop, then starts the sandbox, and the
  process dies before the second record, no stop is armed, and the sandbox runs until the stop after
  the chat's next turn or borrow, or for good when the session was deleted meanwhile. A borrow of an
  idle chat ends the same way when a whole later turn and its stop fit inside its open and the
  session is not deleted, since the stop for its death is keyed on the turn before.
- **An archived session is read-only for plugins (#5690).** A plugin that changes what the session
  holds borrows through `host.writableSandbox(conversation)`, which rejects with
  `ConversationArchivedError` (HTTP 409 `zukhruf/session-archived`) while the tree is archived, as
  `enqueue` does, and only then borrows; `host.sandbox()` keeps serving reads. So an upload
  (`POST /session/:sessionId/uploads`) to an archived session starts no container, while a `GET` of
  a file still borrows, and so starts the stopped sandbox, which with `idleTimeoutMs: false` nothing stops
  again (the user kept reads working, 2026-11-25). `publish_upload` borrows with `sandbox()`: it runs
  in a turn the host admitted (collaboration in an archived sub-agent), which already changes the
  sandbox through its own tools. The check reads the root before the borrow, so an upload that
  passed it just before an archive commits still writes once.
- **Archive.** `archiveSession` stops the tree's sandboxes at once (#5135 step 9). The admission that
  marks every member archived also schedules, for each member whose sandbox can stop, a wake due at
  `archivedAt`, keyed on the member's latest turn, through `AdmissionScope.sandboxIdleWakes`, and
  forgets the member's last use, so no idle window holds that stop back: the
  Postgres storage sends it in the admission's transaction, and the embedded storage keeps it in its
  outbox until the relay sends it, as it does settle intents. So the stop is as durable as the mark,
  though a second archive answers 409. Once the admission commits, each member's armed stop is
  cancelled, its id derived from the member as read before the mark. The wake's handler is the idle
  stop's: any worker delivers it, and a stop that fails is delivered again (20 times, backing off to
  60 s). A running turn is cancelled only after the mark, so the wake can find the chat still
  `active` and stop nothing; that turn's settle then arms a stop at its `finishedAt`, since the idle
  time is none, and so does each turn that collaboration runs in an archived sub-agent. Unarchive
  starts nothing; the next turn's `resume()` does. An arm reads the chat and schedules inside the
  tree's admission, so it comes wholly before the archive's mark, and the archive cancels its stop,
  or wholly after it, and its stop is due at once.
- **Fire.** The handler checks the payload against the wake's id, which covers its due time (not
  against `runAt`: pg-boss delivers a retry later, at its backoff), then, inside the
  tree's `residency.admit`, stops only when the chat's latest turn is still the wake's, the chat
  is still idle, and the wake is not due before the last use after that turn plus `idleTimeoutMs`.
  Every turn push and every recorded use admits through the same lock, so no turn starts and no use
  is recorded between the check and `environment.stop(chat)`. A cancel is cheap but no barrier (a
  fetched wake still runs), so this re-check is what makes a late wake harmless. Any worker can
  deliver the stop, including one that never ran the chat's turns. The admission refuses the wake of
  a session being deleted, or deleted, and the handler then removes the sandbox with
  `environment.delete(chat)`: a borrow whose process died can have started it after the delete
  removed it. A removal that fails is delivered again, as a stop that fails is.
- **A wake that comes too early arms the stop for the end of the last use's window**, in the
  admission that found it early. That is the last borrow's own wake when it armed one, so nothing is
  added. It is a new wake when nobody else would arm one: the borrow failed or its worker died before
  it armed, or a deploy raised `idleTimeoutMs`. So a wake that stops nothing for a later use never
  leaves a sandbox running for good. The handler compares stored times only, never its own clock: a
  wake is delivered once the database's clock reaches its due time, and a use is stamped by that
  same clock, so a worker whose clock is wrong cannot cut a borrow's window short. A turn's window
  still starts at `finishedAt`, which the turn's worker stamps.
- **A parked approval keeps the sandbox running.** A head that waits on an approval is `active`, so
  nothing arms, as in eve, where a turn waiting for approval is still an open turn. An approval that
  nobody answers keeps the sandbox running until the backend's own limits apply.
- **Each sub-agent's idle is its own.** A child is its own conversation with its own declaration,
  sandbox and idle time: its sandbox stops after its own `idleTimeoutMs` while its parent waits in
  `wait_agent`, and the parent's keeps running and stops on its own window.

## Session delete and archive _(Built, #5135)_

`AgentHost.deleteSession`, `archiveSession` and `unarchiveSession` take a root chat this runtime
owns and act on its whole tree, every sub-agent chat included, as Codex's `thread/delete`,
`thread/archive` and `thread/unarchive` do. Any other chat, and a deleted one, rejects with
`ConversationNotFoundError` (HTTP 404 `zukhruf/session-not-found`), and so does a tree being
deleted, except to `deleteSession`, which finishes it. Each member's status is
published at the end, which `subscribeConversationStatus` delivers as a `deleted`, `archived` or
`unarchived` event and `GET /events` as one `{type: 'change', resource: 'conversation', id,
lifecycle}` per member.

### Delete

- **The marker, then two admissions.** The first admission to the tree marks the root
  `deletingAt`. From then on the tree reads as absent: `AgentResidency.admit` refuses every turn
  push into it, `createSession`, `sessionExists` and `listHistory` skip it, and a plugin's borrow
  refuses it. The second admission, once everything outside the rows is gone, removes each
  member's mail, streams, chat row, admitted messages (its `zukhruf_admitted_messages` rows) and
  last use of its sandbox (its `zukhruf_sandbox_uses` row), deepest first and the root last, and
  writes each member's tombstone. A delete cut short leaves the marked root, so calling it again (a
  second `DELETE`) finishes it; `DELETE /session/:sessionId` therefore skips the `sessionExists`
  check the other routes make.
- **Live work stops first.** After the marker, the delete forgets each member's jobs, cancels
  its queued and running streams (which aborts a running turn on any worker), waits at most
  10 s in all (Codex's shutdown bound, no option) for the running turns to exit and carries on
  after that, then forgets the jobs again for a turn that parked or failed on its way out. A turn
  that outlives the wait fails on the deleted rows; its orphan finds no stream and settles without
  resolving the chat, and a status read opens no context engine: it reads the chain head through
  the store and writes nothing, so nothing creates the chat again (#8901).
- **The hooks, in order.** Each member, deepest first, goes to every plugin's
  `conversationDeleting` while its metadata is still readable: `schedules()` archives each task
  whose target is the member, and `conversationScheduling()` cancels the cron, dynamic and
  dispatching wakes its metadata names. A wake the delete could not cancel (a successor armed
  while its wake ran) finds the chat gone when it fires, and its handler treats
  `ConversationNotFoundError` as done. Then each member's idle stop is cancelled, its held handle
  forgotten and its sandbox removed with `environment.delete`. Then the stack's
  `conversationDataCleanup(conversations)` gets every member at once, to remove what the host
  keeps outside the framework (volumes, object-storage prefixes). A rejection of either hook, or of
  `environment.delete`, aborts the delete before any row goes, and the retry calls them again.
- **The tombstone.** Chat ids are client-minted, so a stale tab could otherwise start a fresh,
  empty session or sandbox under a deleted id. The second admission records each member in
  `zukhruf_deleted_conversations (chat_id PRIMARY KEY, deleted_at)`, which keeps no owner: a deleted
  id is refused for every user, on every worker, as Codex never returns a deleted thread.
  `AgentResidency.admit` refuses it, so every turn, mail delivery and new root does;
  `createSession` creates a root only through such an admission; and the plugin host's `sandbox()`
  and `writableSandbox()` refuse it for a chat with no agent. `sessionExists` reads no tombstone,
  because the rows and the tombstone commit together.
- **A stale handle never re-creates a deleted chat's sandbox.** Another worker can still hold a
  handle it opened before the delete. `ConversationSandboxes` opens a chat again only when the
  host's `reopenable` check, read from the directory, finds the chat an agent of a tree whose
  root is there and not marked `deletingAt`. Otherwise it forgets the handle, closes it and
  rejects with `ConversationNotFoundError`.
- **Residual race.** A plugin's borrow reads the marker and the tombstone before it opens the
  sandbox. For an idle chat whose sandbox stops after an `idleTimeoutMs`, it then records its use in
  an admission to the tree, which refuses it with `ConversationNotFoundError` once the marker has
  committed, however long it waited for the tree's lock, so it opens nothing. A borrow that passed
  its last check just before the marker commits can still open the sandbox after the delete removed
  it: the deleting worker waits only for its own opens, and cannot wait for another worker's. The
  borrow's second record then meets the same refusal, so it removes the sandbox and rejects with that
  error; when its process dies first, the stop it armed before the open removes the sandbox. Both
  remove by the chat's exact sandbox name, which the tombstone keeps from any later chat. The sandbox
  still stays in four cases: `idleTimeoutMs` is `false` or the environment cannot stop, so a borrow
  records nothing; the borrow was made while the chat was active and its process dies (see What no
  stop covers under Sandbox idle stop); a turn that outlives the delete's wait keeps the chat
  `active` at the second record (#10939 for the first and this one); or a removal fails and no stop
  is left to retry it: an active chat's borrow has none, and a stop is retried 20 times (#10892). While the delete is unfinished, `deleteSession` again removes it;
  once the session is deleted, that rejects with `ConversationNotFoundError`, and only the
  environment's own `delete(chat)` removes it.

### Archive and unarchive

- **Archive marks every member in one admission, then interrupts.** An archived root rejects a
  second archive with `ConversationArchivedError` (409 `zukhruf/session-archived`). The same
  admission schedules the stop of each member's sandbox that can stop (see Archive under Sandbox
  idle stop). Then the stops each member's latest turn armed are cancelled, and each member's
  turns are interrupted as Stop interrupts them (see Interrupting a turn), the root first and then
  its descendants, deepest first: its queued turns first, against the head read before any of
  them, so a lone question is kept with the marker and a turn queued behind another (a follow-up
  parked behind a pending approval included) is dropped; then its running turns, which record
  their input and the marker as they exit. It waits at most 10 s in all. Archive parks nothing,
  as Codex's `thread/archive` is a shutdown, `abort_all_tasks(Interrupted)`
  (`core/src/session/handlers.rs`). Mail is never dropped: it stays in the MailboxStore, and a
  member's running turn that ends with mail pending wakes it again.
- **Archived means hidden and read-only.** `listHistory` hides an archived root, and
  `listHistory(userId, { archived: true })` lists only archived ones. Everything stays readable.
  `enqueue` refuses the tree with `ConversationArchivedError`, a user's turn and a plugin's alike,
  so an archived chat runs nothing on its own: a `schedules()` run that targets it fails, and a
  conversation-scheduling occurrence that falls due is skipped while a recurring cron keeps its
  next occurrence armed. A message turn a worker finds queued in an archived tree (an archive cut
  short before its interrupts) is interrupted then. Mail still runs a member's turn, as
  collaboration resumes an archived sub-agent. A plugin
  that changes the session borrows through `writableSandbox`, which refuses it (see An archived
  session is read-only for plugins).
- **Unarchive clears every member's mark in one admission** and resolves with the session's
  history item. It runs nothing, since archive parked nothing. A root that is not archived rejects
  with `ConversationNotArchivedError` (409 `zukhruf/session-not-archived`). It starts no sandbox;
  the next turn's `resume()` does.

## Session title _(Built, #5991, #6436)_

- **The runtime titles a session (#6436).** `chat()` in `@deepagents/context` writes no title.
  Without `title: { model }` on the root declaration a session has no title until it is renamed,
  and a host lists its preview. With it, a root turn of a session that has a preview and no stored
  title starts a title call beside the turn, after `chat()` returns its stream:
  `generateText` with `Output.object({ title })`, the title prompt context's `role()` rendered
  (`SessionTitles` in `@deepagents/sessions`, `packages/sessions/src/session-title.ts`), and the chain's first user message as `sessionText` normalizes it
  (markers of attached uploads dropped, whitespace collapsed, not cut), with the turn's resolved
  `providerOptions` and telemetry under `functionId: 'zukhruf.session-title'`. The turn never
  waits for it, so the answer, its write and its usage end as they would without it (#6449). A
  sub-agent's chat is never titled.
- **One guard, the store's lock.** The call writes `{ title }` only while the stored title is
  undefined, so the first title wins, a rename made meanwhile is kept, and a duplicate call (two
  turns, or two hosts, before the first title lands) costs one small model call and writes
  nothing. No process keeps an in-process map or lock. A written title is published as `titled`
  (below). A failed call, or one that answers an empty title, writes nothing and emits a
  `SessionTitleWarning` (`DEEPAGENTS_ZUKHRUF_SESSION_TITLE_FAILED`); the next turn calls again. A
  session deleted during the call stays deleted; an archived one is still titled.
- **The host owns the calls.** `SessionTitles` is built once per runtime host and disposed right
  after its workers: Stop does not end a title call, and the host's dispose aborts every call and
  waits for each to settle, before the stores and the status projector close.
- **Rename (Codex `thread/name/set`).** `setSessionTitle(conversation, title)` takes a root chat
  this runtime owns, trims the title and rejects an empty one with `EmptySessionTitleError` (400
  `zukhruf/session-title-empty`); any other chat, and one being deleted, rejects with
  `ConversationNotFoundError`. It writes under the same lock, so a title call still running keeps
  the rename. `POST /session/:sessionId/title` with `{ title }` answers 204.
- **A rename is announced (Codex `thread/name/updated`, #6436).** `setSessionTitle` stores the
  rename's time in the root's `metadata.zukhruf.titledAt` beside the title, strictly later than the
  last one, and resolves after it publishes the conversation's status. The projector reads the
  root's stored title and `titledAt` and compares the pair with the one this process last saw, as
  it does `archivedAt`: a pair it has not seen emits `{ type: 'titled', conversation, title }`, and
  a projection whose status is unchanged still hints other processes, which re-read the same pair.
  So every rename is announced, one to the same title included, as Codex sends
  `thread/name/updated` on every set; only a root announces. A process that first projects a
  titled root (after a restart, or on an observer's first hint) announces its title once, and a
  generated title is published as soon as it is written. `GET /events` carries it as
  `{ type: 'change', resource: 'conversation', id, title }`.
- **The preview is stored at admission (#6436).** `enqueue` creates a missing root with the same
  `loadOrCreateRoot` that `resolve()` uses, inside the admission, so a session is in `listHistory`
  as soon as its first message is admitted, by HTTP, `AgentRuntime.enqueue` or a schedule alike. A
  user message that is not `regenerate-message`, on a root with no `lastTurnId` and no preview,
  stores its preview in `metadata.zukhruf.preview` under the store's lock: its text without the
  `[Image|Video|Audio #N]` markers whose N indexes the message's `metadata.uploads` (1-based, all
  kinds in one sequence; a marker with no receipt is the user's own text and stays), whitespace
  collapsed, the receipt names joined with ", " when no text is left, cut at 60 graphemes
  (`Intl.Segmenter`) then '…', as Codex desktop's fallback thread title. Only a root has a preview
  (`AgentThread` refuses one on a child). `AgentHistoryItem.preview`, and so `GET /history`,
  carries it; a session admitted before #6436 has none.

## Session read _(Built, #6056)_

- **A UI reads a projection, not the chain (Codex `thread/read`).** `AgentObservation.read()`,
  served as `GET /session/:sessionId`, returns `{ messages, turns, status, archivedAt? }` (HTTP adds
  `sessionId`). Codex builds a thread's UI items only from real user input and agent output
  (`protocol/thread_history.rs`); the response items it writes for the model stay in the rollout.
  The raw chain stays `observe().engine.getMessages()`.
- **Model-only user messages are tagged when they are written.** `metadata.zukhruf.contentKind`
  carries Codex's `ContextualUserFragment::content_kind`: `generic.turn_aborted` for the marker,
  `skills.selected_skill_instructions` for a mentioned skill's instructions
  (`ext/skills/src/fragments.rs`), and `multi_agent.inter_agent_message` for mail, at a turn's start,
  on a mailbox wake and mid-turn alike (`core/src/context/inter_agent_message.rs`). The kind sits
  beside the existing payload keys (`skillInstructions`, `interAgentCommunication`), which stay as
  they are. The projection drops a user message by its tag, or when context marks it a synthetic
  reminder (`isSyntheticReminderMessage`), never by its text.
- **Turns.** `turns` is `[{ turnId, status, messageIds, error? }]`, Codex's `Turn` with its items as
  the ids of messages in `messages`. One walk of the chain groups them: a user message opens its turn
  (`AgentTurnId.fromRequest` of its id, as enqueue derives it); an assistant message whose id is
  another turn id of the conversation opens that turn (a mailbox wake has no user message); any
  other assistant message, a mid-turn segment included, joins the open turn. An assistant
  placeholder with no parts is not shown. The status comes from the turn's stream, read with one
  `listStreamIds` per stream status: `completed` and `failed` (with the stream's `error`) as they
  are, `cancelled` as Codex's `interrupted` once the turn is no longer the queue's active job
  (until then its worker is still recording, and it reads `inProgress`), `running` and a reopened
  `queued` as `inProgress`. A
  turn with no stream row, forked from a parent's history, reads `completed`.
- **A started question before it is stored.** The read takes the queue's current turn before the
  chain. When that turn is a user's submitted question (the `UserQuestion` an interrupt records)
  and the chain has not opened its turn yet, the read appends the question from the queued turn
  under an `inProgress` turn, with its own message id, which is the id the chain will store and
  the turn id derives from. This is Codex's started turn: queued with nothing ahead of it, or held
  by a worker in setup before `#recordInput`. Nothing is written to the chain at enqueue (#5800): enqueue only creates a missing root and stores its preview (#6436 step 1). Reading the
  queue first means a question its worker stores in between is read from the chain, never missed
  or listed twice. A turn queued behind another (Codex's steer), a regenerate, a continuation and
  a mailbox wake are not listed from the queue; whether the session is busy is `status`.

## Stacks: one runtime, explicit adapter composition

A **stack** binds the runtime's needs to one platform (Cloudflare, Node+Postgres, …) and is the
deploy target. Decision: **one runtime, swappable adapters** — write the orchestration once, supply
platform adapters.

For that to hold, timed continuation must be **event-driven, not loop-state-driven**: the runtime
persists application state, requests a one-shot wake, and reconstructs the action when the host
delivers it. Queue-native approval continuation, mailbox wakes, and immediate asks continue through
`TurnQueue`; only time-based application wakes use `WakeScheduler`. No continuation depends on
in-memory timer state.

**Compute is long-running only. Serverless is out.** A turn runs start-to-finish in one execution
(Node/container process, or a Cloudflare Durable Object spanning long turns via alarms). Pure
short-lived functions (Vercel) are excluded — they would force cross-invocation slicing, i.e. the
step-level checkpointing we deferred.

Ports (the runtime's needs):

| Port                  | Node+Postgres                            | Cloudflare Durable Objects                    |
| --------------------- | ---------------------------------------- | --------------------------------------------- |
| ContextStore          | Postgres                                 | DO storage / D1                               |
| StreamStore           | Postgres                                 | DO storage                                    |
| MailboxStore          | Postgres                                 | DO storage                                    |
| ChangeSource          | `LISTEN/NOTIFY`                          | **absorbed** (DO WebSocket)                   |
| Queue (pending turns) | Postgres/PgBoss                          | **absorbed** (actor addressability)           |
| WakeScheduler         | pg-boss `sendAfter()`                    | **absorbed** (DO alarms)                      |
| Compute / executor    | worker pool + per-conversation **lease** | one actor per `chatId` (serialization free)   |
| Sandbox               | Docker                                   | gated — no Docker → Daytona/E2B/CF-containers |

Key subtlety: on a Durable Object, several ports are not _implemented_ — they are **absorbed** by the
platform (the actor _is_ the queue, change-source, wake scheduler, and per-conversation serializer).
So the adapter seam must allow "this capability is provided intrinsically by the host," or we'd
bolt redundant infrastructure onto a platform that already provides it. The unifying abstraction is
therefore a **per-conversation executor**: native as a DO, leased on Node.

## Built (implemented + verified)

**Durable streams, reconnect, the background executor, timed scheduling, and explicit stack ownership
are now built** (see the executor, timed-scheduling, and stack sections). Still designed-not-built:
the full Node+Postgres and Durable Object platform bundles.

- `agent.ts` — `defineAgent({name, model, sandbox, instructions, tools?, skills?, subagents?})`
  returns a pure declaration with caller tools and a normalized subagent list. `sandbox` is a
  `ZukhrufSandboxDeclaration` `{environment, idleTimeoutMs?, open(ctx: {chatId, userId})}` so each
  independent chat owns its sandbox. It is a union: a `StoppableSandboxDeclaration` (its environment
  has `stop`) carries `idleTimeoutMs: number | false`, and a `SessionSandboxDeclaration` (its
  environment has no `stop`) has none. `name` is the stable declaration identity persisted in chat metadata.
- `sandbox/define.ts` — `defineSandbox(environment, opts?) → ZukhrufSandboxDeclaration`
  (backend-agnostic `createBashTool` wrapper; a `StoppableSandboxEnvironment` (Docker, Apple
  container, microsandbox) requires `opts.idleTimeoutMs`, a non-negative safe integer or `false`
  (else `RangeError`), and any other environment (virtual, Daytona) takes none; seam = `SandboxEnvironment` and its `ChatSandbox`
  handles; exposes the configured working directory to the runtime and leaves uploads explicit
  through the existing `uploadDirectory` option; proven over docker, microsandbox + virtual).
- `instructions.ts` — `defineInstructions(...fragments) => fragments`.
- `runtime/plugin/plugin-agents.ts` — snapshots each plugin's immediate Markdown agent files during
  host initialization. Each file is parsed by `@deepagents/context`'s `parseAgentFile` (Claude Code's subagent format:
  `name`, `description`, a `skills` list, the Markdown body as instructions; other fields ignored,
  `tools`/`disallowedTools`/`permissionMode` refused; the filename plays no part).
- `runtime/plugin/agent-skills.ts` — loads and validates plugin-contributed skill directories once
  during host initialization. Each declaration selects skill names explicitly, and the executor
  copies only those skills' directories into that agent's sandbox and prompt. Plugin skills never
  implicitly pass to subagents. Separately, it discovers preinstalled `skills/<dir>/SKILL.md`
  children from a configured sandbox on the conversation's first executable turn, persists the
  `{name, description, path}` catalog, and reconstructs the same stable `@deepagents/context` skills
  fragment on later turns without rediscovery. Both parse with `parseSkillFrontmatter`, as Codex
  does (Codex origin/main af7194230, `codex-rs/skills/src/parser.rs`, `ext/skills/src/loader/host.rs`):
  a skill's name defaults to its directory and need not match it, a directory without `SKILL.md` is
  no skill, and a `SKILL.md` that fails to load is left out with a `SkillLoadWarning`
  (`DEEPAGENTS_ZUKHRUF_SKILL_LOAD_FAILED`, Codex's `failed to load skill {path}: {message}` log
  line). The catalog follows `skills()`'s order and its Codex budget; when the budget leaves skills
  out, the executor streams Codex's warning once per turn as `{ type: 'data-warning', data:
{ message } }`, Codex's `WarningEvent`. A user message that names a skill (`$name`, or
  `[$name](path)`) injects it as Codex does (`codex-rs/skills/src/selection.rs`,
  `ext/skills/src/host_prompt.rs`, `core/src/session/turn.rs`): `collectExplicitSkillMentions` from
  `@deepagents/context` selects from the catalog, the executor reads each `SKILL.md` from the
  sandbox, and records one user message per skill, `skillInstructions`' `<skill>` block with
  `metadata.skillInstructions = { name, path }`, after the user message and before the turn's
  assistant placeholder, so later turns keep it in history and a regenerated turn injects it again.
  Only the user's own message is scanned, never inter-agent mail. A plugin skill's `SKILL.md` is cut
  to 8000 bytes with Codex's ``Skill `{name}` exceeded the main prompt context limit and was
truncated.``; a sandbox skill is injected whole. A `SKILL.md` that is gone leaves its skill out with
  Codex's `Failed to load skill {name} at {path}: …` as a `data-warning`, and the turn runs; a
  sandbox read that throws fails the turn. The sandbox and the skills load before the chain is
  recorded; when that setup fails, the turn's message and placeholder are still recorded, as Codex
  records the input before it loads skills.
- `runtime/agent-runtime.ts` —
  `const runtime = new AgentRuntime(rootDeclaration);` then
  `await using host = await runtime.initialize(stack);` gives an `AgentHost` with
  `{ enqueue(conv, {message, trigger}) → {id, stream},
deliver(communication, mode) → void,
observe(conv) → AgentObservation {engine, resume, status(streamId?), conversationStatus(), cancel(streamId?)},
subscribeConversationStatus(signal) → Promise<AsyncIterable<ConversationStatusEvent>>,
work({concurrency?}) → AsyncDisposable }`.
  It wires `AgentControlPlane`, `AgentTurnExecutor`, `ApprovalController`,
  `AgentStatusProjector`, and `MailboxCoordinator` once, then contributes plugin tools, lifecycle,
  owner-checked metadata access, and conversation-availability notifications through the typed
  plugin contract. Enqueue
  remains idempotent on the required caller-supplied key and returns its conversation-scoped
  durable id. Instructions are seeded
  **unconditionally per turn** (the old `getTurnCount()===0` guard ran reopened conversations with
  an empty system prompt).
- `plugins/conversation-scheduling/` — the opt-in `conversationScheduling()` capability, conversation
  metadata coordinator, and `CronCreate`, `CronList`, `CronDelete`, and `ScheduleWakeup` tools. It
  takes a `WakeScheduler` from `queue/`, whose `PgBossWakeScheduler` adapter uses a borrowed pg-boss
  instance and one-shot `sendAfter()`; the coordinator owns recurrence, replacement, expiry, catch-up, deterministic occurrence IDs,
  deferred turn conversion, and settlement catch-up.
- `plugins/schedules/` — the complete Scheduled Tasks plugin: control plane, persistence,
  recurrence, workers, runtime execution, and optional file source.
  Product-owned task and run rows share PostgreSQL with pg-boss; PGlite runs the same schema for
  local hosts and tests. It accepts RRULE or five-field cron recurrences with persisted IANA
  timezones, exposes future-task management and independent run review, and commits every
  occurrence, dispatch, reconciliation, or cancellation job in the same transaction as its
  authoritative state. The opt-in plugin owns its initialization and worker lifecycle, launches
  each run as a fresh root task by default or into an explicitly configured owner-scoped existing
  conversation, and exposes the same management API directly.
  Database triggers publish owner-scoped task/run change hints after commit, including worker-owned
  transitions; its HTTP projection contributes those hints to the shared `/events` stream.
  Its `scheduleFiles` source compiles top-level `agent/schedules/*.md` declarations during runtime
  initialization; removed files pause rather than delete their durable tasks. The AgentHost
  adapter supports new- and existing-conversation targets; other execution targets remain
  application choices rather than scheduler concepts.
- `@deepagents/sessions` (`packages/sessions/src/agent-path.ts`, `agent-thread.ts`, and
  `agent-directory.ts`) — canonical rooted addressing, durable thread identity, and
  ContextStore-backed tree discovery. `control-plane/agent-status-projector.ts`
  translates transcript and stream state into agent-list status and terminal mail without leaking
  `ContextEngine` into `AgentControlPlane`. `@deepagents/team` (`packages/team/src/spawn-agent.ts`, `message-tools.ts`,
  `list-agents.ts`, `wait-agent.ts`, and `interrupt-agent.ts`) holds the thin model-facing adapters over
  `TeamControl` (`team-control.ts`), which `AgentControlPlane` implements. The projector is package-internal and the adapters are internal to `@deepagents/team`; the customer barrel
  exposes the runtime, DSL, domain values, and store/queue ports and adapters.
- `@deepagents/team` (`packages/team/src/mailbox/`) and `mailbox/coordinator.ts` — durable `MailboxStore` over a SQLite or Postgres database of the caller, stable communication IDs,
  durable-before-wake delivery, FIFO drain, and a transactional begin/enqueue-active/end
  handoff keyed by the active turn's stream ID. This tiny activity record orders queue-only delivery
  across worker processes and rejects stale end-turn attempts; it is not a thread store, execution
  queue, claim, acknowledgement, or lease protocol. Initial asks may consume only the leading
  queue-only prefix so an earlier trigger and everything after it retain FIFO order.
- `queue/` — `TurnQueue` port + `PgBossTurnQueue`, including required durable
  `getTurnActivity(): idle | queued | running` status inspection plus exact active/oldest-queued
  lookup and stream cancellation. The latter two are architecture-forced adapter capabilities for
  model-facing interruption: pg-boss must free a strict-FIFO key and signal an active worker, while
  an actor host may absorb both capabilities (see the executor section). Also the `WakeScheduler`
  port and its `PgBossWakeScheduler` adapter, used by conversation scheduling and the storages'
  sandbox idle wakes.
- `storage/` — the `AgentStorage` port (the four parts, `sandboxIdleWakes`, `settleQueue` and `admit`), `PostgresAgentStorage`, and
  `EmbeddedAgentStorage` (SQLite + PGlite pg-boss, admission gate, turn and settle outboxes and relay).
- `runtime/conversation-status/projector.ts` — Codex `thread/status/changed` for hosts. `ConversationStatus`
  is `idle | active{activeFlags: waitingOnApproval | waitingOnUserInput} | systemError`, derived
  from durable state (queue activity, unsettled tool parts at the chain head unless the head's own
  stream is still queued or running — so a cancelled approval continuation waits again — and the
  latest stream's status; active beats systemError beats idle), so
  `observe(conv).conversationStatus()` is correct from any process. Availability for host enqueues
  is the same projection: a conversation is available unless it is `active`.
  `subscribeConversationStatus(signal)` resolves only after its cross-process listener is live, then
  yields the changes this process observes: every committed admission
  (`AgentResidency.admit` publishes each conversation it pushed to, so host asks, spawns, mailbox
  wakes, and recovery pushes all count), the executor's stream claim, approval parking, queue
  settle (`onSettled` publishes status and nothing else; the follow-ups run from settle intents),
  and `observe().cancel()`. Each signal re-reads and dedupes, so duplicates are free and a publish
  never rejects into `onSettled`. Cross-process push is opt-in through
  `conversationStatusChanges: ConversationStatusChangeSource` (`runtime/conversation-status/change-source.ts`):
  a local change also `notify`s a wake hint carrying only `{chatId, userId}`, and a subscribing process
  re-reads on each hint, so the payload can never be stale. `PgBossConversationStatusChangeSource`
  (`runtime/conversation-status/pg-boss-change-source.ts`) raises `pg_notify` through the pg-boss
  database and subscribes through pg-boss's `IDatabase.listen`, which the pooled Postgres driver and the
  PGlite adapter both implement; the remote subscription is held only while a local subscriber exists.
  HTTP folds status changes into the user-scoped SSE `GET /events`
  (`capabilities.events`); history uses the same projected status shape for its
  initial snapshot. Event sources attach before `ready`; a source reconnect is
  another `ready`, so the browser repairs missed lossy notifications by
  rereading authoritative history and schedule APIs. Schedule table triggers
  contribute task/run changes after commit without browser polling.
- **Child activity and progress** — successful control-plane spawn, message, follow-up, and
  interrupt operations record activity; the shared terminal projection records completion,
  failure, or cancellation after excluding approval/input pauses, except a queued child's
  cancellation, which `TurnInterruption` records in its cancel admission (the receipt shape's
  second copy, `docs/copied-completion-receipt.md`, #6321). Receipts live in reserved
  `zukhruf.childActivities` context metadata, with at most one receipt per kind per child and no
  message content. Deterministic spawn/interrupt/completion IDs deduplicate retries. Mailbox
  storage remains transport-only. Conversation changes carry an optional `child` projection
  (owner-scoped tree identity, queue/terminal/wait state, and activity receipts), even when the
  coarse conversation status stays unchanged. The existing cross-process hints re-read this
  projection; notifications remain lossy state changes, not a replayable operation log.
  Root history snapshots include their own `children`, so a fresh host or reconnect can recover
  the view. DevTool consumes the same owner event connection and shows only the selected tree's
  children in chat/history, one row per child. Activity storage failures cannot fail an accepted
  operation; durable queue/stream state remains the execution authority.
- Integration suites cover enqueue/work/observe durability, ownership and stream isolation,
  topology validation, approval continuation and sibling-decision races, failed-continuation
  settlement and parked-turn revival, cancellation during setup and the atomic execution-claim
  race, crash recovery and stale-orphan isolation, turn-specific terminal projection,
  mailbox FIFO and cross-worker safe-boundary delivery, concurrent/retryable spawn, canonical
  sibling messaging, genuine root/child/grandchild execution, follow-up ordering, root rejection,
  queued/running/approval-paused-as-running/terminal tree status, caller-mailbox wait/timeout/cancellation,
  queued and cross-runtime active interruption, target reuse, and idempotent
  success/failure/cancellation forwarding. Scheduling coverage exercises the public runtime and
  adapter boundaries over PGlite and Docker-gated PostgreSQL, including
  duplicate delivery, worker death, receipt-first transitions, conversation isolation, busy-window
  coalescing and FIFO ordering, cancellation, expiry, catch-up, spent-receipt cleanup, transactional
  task/run deduplication, generic execution handoff, independent review, and restart recovery.
- Backends switch by composition in the demo sandbox declarations
  (`defineSandbox(new DockerSandboxEnvironment({namespace}), {idleTimeoutMs})` ↔ microsandbox etc.);
  `docker.ts`/`daytona.ts` deleted (no presets, no dispatcher flag).

## Open (deliberately deferred)

- **Non-idempotent post-crash continuation recovery** — process-kill detection, one automatic replay
  for opted-in idempotent approval tools, terminal failure, and chat unblocking are built. Provider
  reconciliation and exact resumption through a tool-call journal remain deliberately deferred.
- **Observe / reconnect UX** — the owner event reconnect protocol and snapshot resync are built; how
  a reconnecting client discovers an in-flight turn's content (head message + stream status) and what
  it sees at each queued/executing state remains open.
- **General pause vs cancel** — approval parking is built, while arbitrary suspend/resume of a
  running model turn remains undecided. Cancel is terminal for queued/running streams.
- **Per-turn bounds** — step / token / wall-clock / no-progress caps as automatic terminals.
- **Multi-agent unloading** — the resident-children cap is built (atomic admission, see the parity
  section); Codex-style LRU unloading of idle terminal/interrupted children is not, so idle children
  stay persisted and listed.
- **Per-chat sandbox GC** — the host closes its per-chat sandbox handles when it ends, which never
  stops or removes a sandbox. Before a turn borrows a held handle it resumes it; a handle whose
  sandbox was removed outside it (`SandboxNotFoundError`) is closed and the turn opens the chat
  again. The runtime stops an idle or archived chat's sandbox and keeps its files (see Sandbox
  idle stop). Deleting the session is the only event that removes anything: each member's sandbox
  goes through its environment's `delete`, and the stack's `conversationDataCleanup` removes the
  durable data the host keeps (a volume the app chose, an object-storage prefix); see Session
  delete and archive. A session nobody deletes keeps its stopped sandboxes.
- **Queued-turn visibility** — `resume()` only sees executing/executed turns (the chain mutates at
  execution time). `conversationStatus()` reports a queued turn as `active`, but a reconnecting
  client still can't stream a turn that is queued but unstarted; folds into the observe/reconnect
  UX item.

_Resolved by the executor build:_ **mid-turn message contract** → queue (strict FIFO per chat,
structural via `key_strict_fifo`, whose per-key head selection prevents cross-chat starvation);
**sandbox lifetime** → per-chat, named from namespace and chatId, open = attach, start or
create; **workspace durability** → the per-chat container persists, so the FS survives across
turns, workers, and restarts (durable volumes hold the files that must outlive a deleted sandbox).\_

## Principles carried throughout

- **Caller composes; no backend bundling.** No `{backend: 'docker'|'daytona'}` flag — the caller
  picks the value. (A _stack_ is the exception that proves it: a coherent bundle of ~6 ports that
  must agree, not a single hidden choice.)
- **Strict contracts over lenient fallbacks.** The store is required; no silent in-memory default.
- **No in-memory continuation state.** Anything needed to resume a turn must round-trip the store —
  the same discipline that makes it durable also makes it portable.
- **The host owns sandbox handles; turns and plugins borrow them.** The host lazily opens one
  handle per declaration and conversation, shares it across turns, and closes it after workers
  stop. Closing never touches the sandbox; the environment's `stop` and `delete` do. The runtime
  calls `stop` for an idle or archived chat and `delete` for a deleted one.
- **Scaffold one primitive at a time**, even erroring, where the error is diagnostic (it pins the
  exact missing dependency).
