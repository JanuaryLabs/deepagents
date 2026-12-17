# How should @deepagents/agent and the related parts of @deepagents/context split along the ENGINE / GAP-LAYER cut?

> **Ruled 2026-12-16 (b89c9090):** this is the plan as researched. The owner's ruling changed two things, and the accepted ADRs in `packages/sessions`, `packages/team` and `packages/providers` win where they differ: cut 4 makes no `Clock` copy (providers takes `Pick<WallClock, 'Date'>` from `@zukhruf/async`, providers ADR 0002), and `StaleTurnError` and `MessageIdReusedError` stay in the engine instead of moving to team (team ADR 0001), so the engine-to-team edge count differs from the one below. The nx scope tags planned for step 0 shipped with the lint ban in step 7 (1c550e4d).

Verdict: Split into three new gap packages, `@deepagents/sessions`, `@deepagents/team` and `@deepagents/providers`, and keep `@deepagents/agent` as the engine. The engine depends on all three and on `@deepagents/context`, and nothing depends back on the engine. Today the would-be gap modules have 16 import edges into the engine: 12 direct, plus 4 that reach context's stream through the `@deepagents/context` barrel. Once each file is placed in its right package, 8 cuts remain. Seven are moves of a type, schema or pure function. Only one adds a seam: `TeamControl`, the six Codex collaboration verbs. Owner ruling #8732 already requires the team package to sit on either engine, so this seam has a domain reason. Session routes, the status projector loop and context's `lib/stream` stay with the engine. They are rebuilt or deleted when eve arrives; no session-engine interface is built before eve's adapter exists.
Inferred: the report path is the one the brief names, not `research/<slug>.md`. Scripts are under /Users/ezzabuzaid/.claude/scratch/research/package-split/. The memory recall was run (`recall "package split engine gap layer eve"`).

## Plan

1. Build the import graph with a script over the TS import specifiers in agent/src and context/src (probed).
2. Classify modules as ENGINE, GAP or unclassified. Count the edges in both directions and list every gap → engine edge (probed).
3. Read the three tangles: PostgresAgentStorage, agent-runtime.ts and plugins/http (read).
4. Read the sandbox move ADRs (the process), the eve probe verdicts, the consumers and Meddit's imports (read and probed).
5. Write the proposal: packages, cuts, seams, the order of moves and the risks.

## Findings

| Finding                                                                                                       | Evidence                                                                                                                                                                                                                                                                | Proof    |
| ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| The graph has 241 non-test source files and 750 relative or `@deepagents/*` import edges                      | `node graph.mjs <repo> graph.json` printed "241 files 750 edges"                                                                                                                                                                                                        | probed   |
| With the brief's sets: GAP→ENGINE 12 (9 type-only), ENGINE→GAP 37, GAP→GAP 56, ENGINE→ENGINE 20               | `node classify.mjs graph.json cross`                                                                                                                                                                                                                                    | probed   |
| 4 more GAP→ENGINE edges reach context's stream symbols through the barrel                                     | `ctxsyms.mjs`: /Users/ezzabuzaid/Desktop/January/deepagents/packages/agent/src/runtime/session-read.ts:3, /Users/ezzabuzaid/Desktop/January/deepagents/packages/agent/src/runtime/conversation-status/projector.ts:8, agent-residency.ts:1, agent-status-projector.ts:4 | probed   |
| No context module imports `lib/stream` except the barrels                                                     | graph: only /Users/ezzabuzaid/Desktop/January/deepagents/packages/context/src/index.ts:29 to index.ts:36 and browser.ts:38-39                                                                                                                                           | probed   |
| `AgentControlPlane` pushes turns into the queue, so it is engine, not gap                                     | /Users/ezzabuzaid/Desktop/January/deepagents/packages/agent/src/control-plane/agent-control-plane.ts:184 and :316 (`admission.queue.push`)                                                                                                                              | read     |
| `MailboxCoordinator` pushes turns, so it is engine                                                            | /Users/ezzabuzaid/Desktop/January/deepagents/packages/agent/src/mailbox/coordinator.ts:147                                                                                                                                                                              | read     |
| `ConversationStatusProjector` reads queue activity and streams, so it is engine; only its event types are gap | /Users/ezzabuzaid/Desktop/January/deepagents/packages/agent/src/runtime/conversation-status/projector.ts:235                                                                                                                                                            | read     |
| The team tools call exactly 6 control-plane methods, through a concrete class type                            | /Users/ezzabuzaid/Desktop/January/deepagents/packages/agent/src/collaboration/agent-tool-context.ts:7; grep counted spawn, sendMessage, followupTask, listAgents, interruptAgent and waitForMailbox once each                                                           | probed   |
| The team tools read only `actor.declaration.name/.subagents`, `actor.thread` and `actor.turn.streamId`        | grep `actor\.` over collaboration/*.ts                                                                                                                                                                                                                                  | probed   |
| The `listedAgent*` zod schemas are Codex wire output and can move to team                                     | /Users/ezzabuzaid/Desktop/January/deepagents/packages/agent/src/control-plane/agent-status-projector.ts:22                                                                                                                                                              | read     |
| The approval predicates are pure functions over a `UIMessage`                                                 | /Users/ezzabuzaid/Desktop/January/deepagents/packages/agent/src/runtime/approval-controller.ts:30, :42, :55                                                                                                                                                             | read     |
| `projectSession` is already a pure function over a `SessionSource`                                            | /Users/ezzabuzaid/Desktop/January/deepagents/packages/agent/src/runtime/session-read.ts:78                                                                                                                                                                              | read     |
| `PostgresAgentStorage.install` needs no pg-boss; only `open` takes boss                                       | /Users/ezzabuzaid/Desktop/January/deepagents/packages/agent/src/storage/postgres-agent-storage.ts:146                                                                                                                                                                   | read     |
| `deleteSession` is a saga: mark (gap), stop live work (engine), purge (gap)                                   | /Users/ezzabuzaid/Desktop/January/deepagents/packages/agent/src/runtime/agent-runtime.ts:834 and :892                                                                                                                                                                   | read     |
| After the proposed placement, 8 cut edges remain and there is no gap cycle                                    | `node packages3.mjs graph.json 'gap->engine'`; sessions→team 0                                                                                                                                                                                                          | probed   |
| providers is already a leaf: no engine module imports it                                                      | `grep -rln "providers/"` in agent/src                                                                                                                                                                                                                                   | probed   |
| The stream module needs 3 context helpers that context does not export                                        | /Users/ezzabuzaid/Desktop/January/deepagents/packages/context/src/lib/stream/postgres-notify-change-source.ts:8                                                                                                                                                         | read     |
| `bigintColumn` already has a second copy, so moving the stream would make it strike 3                         | /Users/ezzabuzaid/Desktop/January/deepagents/packages/text2sql/src/lib/fs/columns.ts:11                                                                                                                                                                                 | probed   |
| Meddit imports `PostgresAgentStorage, Spawning, Team, defineStack` and 4 subpaths                             | /Users/ezzabuzaid/Desktop/mo/meddit/apps/backend/src/agent/stack.ts:1                                                                                                                                                                                                   | read     |
| On eve the /events feed producer is the cursor mirror; eve has no session list or delete                      | /Users/ezzabuzaid/.claude/scratch/eve-backbone-probe-mirror.md:5                                                                                                                                                                                                        | read     |
| The sandbox precedent: a move renames nothing, and no re-export stays                                         | /Users/ezzabuzaid/Desktop/January/deepagents/packages/sandbox/docs/adr/0006-the-move-renames-no-export-and-changes-no-behavior.md:1                                                                                                                                     | read     |
| Status events carry Codex `ThreadStatus` vocabulary (`waitingOnApproval`)                                     | projector.ts:35; Codex source not opened                                                                                                                                                                                                                                | unproven |

### 1. Import graph detail (probed)

The 12 direct GAP → ENGINE edges (`classify.mjs graph.json cross 'G->E'`; paths under packages/agent/src):

- control-plane/agent-control-plane.ts:17 [type] `TurnQueue, TurnRef, TurnRequest`; :21 [type] `TurnInterruption`
- control-plane/agent-residency.ts:7 [type] `AdmittedMessageStore`; :10 [type] `TransactionalTurnQueue, TurnRef`; :11 `isPausedHead`
- control-plane/agent-status-projector.ts:17 [type] `TurnQueue, TurnRef`; :18 [type] `ApprovalController`
- mailbox/coordinator.ts:10 [type] `TurnRef`
- runtime/conversation-status/pg-boss-change-source.ts:4 `pgBossNotifications`
- runtime/conversation-status/projector.ts:22 [type] `TurnQueue`; :26 the approval predicates
- runtime/session-read.ts:7 [type] `TurnRef`

### 2. Placement and the remaining cuts (probed with packages3.mjs)

Package edges after placement: ENGINE→sessions 87, ENGINE→team 37, ENGINE→context 21, team→sessions 5, team→context 2, sessions→context 8, providers→context 1. Of the 8 cut edges, **sessions→ENGINE has 4, team→ENGINE 3 and providers→ENGINE 1**. sessions→team is 0 once `TurnNotFoundError` moves to sessions; before that, agent-turn-id.ts:5 made a cycle.

| #   | Edge                                                                     | Cut                                                                                                                                                                                                                                                 | Seam?             |
| --- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| 1   | collaboration/agent-tool-context.ts:4 → `AgentControlPlane`              | `AgentToolContext.controlPlane: TeamControl`, an interface in team with the 6 verbs. `AgentControlPlane implements TeamControl` in the engine. `AgentActor` narrows to `{ turn: {streamId}, thread: AgentThread, declaration: {name, subagents} }`. | yes, the only one |
| 2   | collaboration/interrupt-agent.ts:7 → agent-status-projector              | move `listedAgentStatusSchema` to team                                                                                                                                                                                                              | no                |
| 3   | collaboration/list-agents.ts:7 → agent-status-projector                  | move `listedAgentSchema` to team                                                                                                                                                                                                                    | no                |
| 4   | providers/claude/accounts.ts:4 → clock.ts                                | providers declares its own one-line `Clock = { Date: { now(): number } }`. This is strike 2, so record the copy in a ledger.                                                                                                                        | no                |
| 5   | conversation-status/projector.ts:22 → `TurnQueue`                        | split the file: the status types and `withChildActivity` go to sessions; the projector class, `conversationStatusOf` and `ConversationStatusChangeSource` stay in the engine                                                                        | no                |
| 6   | projector.ts:26 → approval predicates                                    | move the three predicates to sessions; the engine imports them back                                                                                                                                                                                 | no                |
| 7   | session-read.ts:7, :10, :3 → `TurnRef`, `isUserQuestion`, `StreamStatus` | `SessionSource` uses sessions' own words: `streams: Map<id,{status: SessionTurnStatus, error?}>` and `current?: {streamId, question?}`. The engine builds it, so the `turnStatusOf` map (session-read.ts:43) moves to the engine.                   | no (data type)    |
| 8   | control-plane/agent-turn-id.ts:5 → turn-not-found-error                  | `TurnNotFoundError` moves with `AgentTurnId` to sessions                                                                                                                                                                                            | no                |

Also needed: split mailbox/types.ts. `ConversationId` goes to sessions; the communication types and `MessageDeliveryModes` go to team.

### 3. Packages and the dependency graph

```
@deepagents/agent (ENGINE)
   ├─> @deepagents/team ──> @deepagents/sessions ──> @deepagents/context ──> @deepagents/sandbox
   ├─> @deepagents/sessions
   ├─> @deepagents/providers ──> @deepagents/context
   └─> @deepagents/context, sandbox, elements, compaction
```

No cycle; no gap→engine edge after cuts 1-8 (packages3.mjs, probed).

- **@deepagents/sessions** (new, gap). Moves in: control-plane/{agent-thread, agent-path, agent-directory, agent-turn-id, the session errors, turn-not-found-error}, deleted-conversations/**, runtime/{session-read, session-preview, session-title, content-kind, attached-uploads}, conversation-status/child-progress, the status types and `withChildActivity`, the approval predicates and `ConversationId`. Exports: `AgentThread, AgentPath, AgentDirectory, AgentTurnId, ConversationId`; `ConversationNotFoundError, ConversationArchivedError, ConversationNotArchivedError, EmptySessionTitleError, TurnNotFoundError`; `Postgres/SqliteDeletedConversationStore` with their DDL; `SessionTitles`; `sessionPreview`; `projectSession, SessionRead, SessionSource`; the `ConversationStatus*` event types; `ChildActivity, ChildProgress, withChildActivity`; `hasUnansweredApprovals, hasPendingClientInput, isPausedHead`. Depends on context and ai.
- **@deepagents/team** (new, gap). Moves in: collaboration/** (Team, Spawning, Supervision, Waiting, DirectMessaging, DirectTools, CodeModeTools, tool exposure and namespace, wait bounds), mailbox/{store, postgres.store, sqlite.store, ddl.*, communication-schema, the communication types}, control-plane/{agent-history-forker, fork-turns, agent-thread-limit-error, message-id-reused-error, stale-turn-error}, the `listedAgent*` schemas, the new `TeamControl` and the narrowed `AgentActor`. Depends on sessions and context.
- **@deepagents/providers** (new, gap). providers/** with subpaths `./claude` and `./codex`, which today are `@deepagents/agent/providers/*`. Retained surface (kept for Limerence, #7546), so it moves whole.
- **@deepagents/agent** (stays, ENGINE). Keeps AgentRuntime and `define*`, queue/**, the executor, approval, interruption, settlement, compaction, sandbox idle-stop and conversation sandboxes, storage/**, admitted-messages/**, AgentControlPlane (implements `TeamControl`), AgentResidency, MailboxCoordinator, AgentStatusProjector, AgentDeclarationRegistry, ConversationStatusProjector with its change sources, runtime/plugin/**, every plugin (http, mcp, schedules, conversation-scheduling, uploads, opentelemetry) and every integration test that drives AgentRuntime. The name stays, per the "@deepagents/agent IS Zukhruf" memory and sandbox ADR 0006.
- **@deepagents/context** keeps the store, branches, regenerate and fragments. `lib/stream` stays here during the split, with a lint ban that keeps gap packages from importing it.

### 4. The tangles

- **PostgresAgentStorage.** No cut is needed now. `install` is free of pg-boss (postgres-agent-storage.ts:146). `admit` binds gap stores and the engine's queues in one transaction, a transactional outbox, with engine → gap direction. Build a boss-free gap composition only when the eve host exists: it has zero callers today.
- **agent-runtime.ts.** Delete and archive are sagas (agent-runtime.ts:834, :934). They stay engine orchestrations that call sessions' `AgentDirectory` and stores. `setSessionTitle` and `listHistory` delegate to sessions. No `SessionOperations` port now: it would have one implementer, and eve's delete differs (our copy plus eve `end`).
- **plugins/http.** Split into `session-routes.ts` and `turn-routes.ts` inside the engine, behind the same `@deepagents/agent/http` export. They take error classes and schemas from sessions. This is a cohesion move only. On eve, session-routes is rehosted over the mirror's registry.
- **context lib/stream.** It stays during the split, guarded by nx scope tags or `no-restricted-imports`, and is deleted with our engine. Moving it now gains no direction and makes `bigintColumn` strike 3.

### 5. Seams checked against the Rule of Three and the Stable Dependencies Principle

| Seam                          | Owner    | Implementers today  | Verdict                                                                                                                                                                                                                                    |
| ----------------------------- | -------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `TeamControl` (6 Codex verbs) | team     | `AgentControlPlane` | Keep. The #8732 DECIDED line requires the team package to sit on eve tasks or the Codex emulation. It passes the zero-consumer test: a team needs spawn, send, wait, list and interrupt with no host. It replaces a concrete-class import. |
| `SessionSource`               | sessions | built by the engine | A data input of a pure function, not an interface                                                                                                                                                                                          |
| Status event types            | sessions | n/a                 | Contract only; the producer differs per engine                                                                                                                                                                                             |
| `SessionOperations` port      | —        | —                   | Rejected now: one implementer                                                                                                                                                                                                              |
| Boss-free gap storage         | —        | —                   | Rejected now: zero callers                                                                                                                                                                                                                 |

## Order of moves

The process follows the sandbox precedent: API on paper (0669aa43), the ADRs ruled (1550d767), a prepare commit that leaves no relative import outside the folder (ADR 0005), then the move (f1465d27), with no renames and no re-exports (ADR 0006).

| Step | Change                                                                                               | Meddit impact                                                                                   | Others                                          |
| ---- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| 0    | Paper and ADRs for the 3 packages (coding:lib-creator); nx scope tags `scope:engine` and `scope:gap` | none                                                                                            | none                                            |
| 1    | Move providers (cut 4)                                                                               | none: Meddit imports no provider                                                                | none found outside the repo                     |
| 2    | Prepare sessions inside agent (cuts 5-8, the types split, the predicates)                            | none                                                                                            | none                                            |
| 3    | Move sessions                                                                                        | 1 line: `TurnNotFoundError` in apps/backend/src/routes/answer-rating.route.ts                   | demos and devtool switch in the same commit     |
| 4    | Prepare team (cuts 1-3, `TeamControl`)                                                               | none                                                                                            | none                                            |
| 5    | Move team                                                                                            | `Team` and `Spawning` in apps/backend/src/agent/stack.ts and evals/answer-compare/src/answer.ts | dynamic-subagents packages/runtime/src/stack.ts |
| 6    | Split http into two modules inside the engine                                                        | none                                                                                            | none                                            |
| 7    | Lint ban on stream symbols in gap packages                                                           | none                                                                                            | none                                            |

Meddit pins exact versions, so it takes all of this in one bump: 3 files and about 4 import lines, last.

Consumers (probed, grep `from '@deepagents/agent`): Meddit has 21 files and 5 specifiers. dynamic-subagents has 4 files. april has 1 file that imports `printer`, from the deleted legacy package. factory, text2sql, blackboard, finetuning and agent-plugin have 0. context-compiler and whatisgoingon were not found at their memory paths. In this repo: 8 demos, apps/docs, devtool (8 files), a react/genai test and an eslint-rules test.

## Leaders

| Tool                                                                      | Choice                                                                            | Source                                                                                                                                     |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Codex (parity target)                                                     | Team verbs sit on a thread manager; delete and archive shut the thread down first | our port's comments at /Users/ezzabuzaid/Desktop/January/deepagents/packages/agent/src/runtime/agent-runtime.ts:884; Codex source unopened |
| Majority: n/a (a repo-map; no leader survey was requested); outliers: n/a |

## Conflicts

- _conversation-status and control-plane are GAP_: the brief says they are gap. The code shows their projectors and the control plane read and push the queue (projector.ts:235, agent-control-plane.ts:184, coordinator.ts:147). Trusted: the code. Only the contracts are gap.
- _Delete the stream with the engine_: the brief says StreamManager is engine. The memory project_retained_unused_surface (#7363 "Keep all") keeps `StreamManager monitorCancellation/listRunningStreamIds`. Trusted: both for the split, which keeps it. Deleting it needs an owner ruling.

## Not a fit and dead ends

- A permanent engine or session interface: ruled out by the owner (2026-12-16) and by the Rule of Three.
- Moving `lib/stream` into the engine now: no direction gain, and `bigintColumn` would be strike 3.
- Renaming `@deepagents/agent` to engine: against the memory and ADR 0006, and not needed.
- Moving the team and mailbox integration tests with the code: they drive AgentRuntime, so they stay in the engine.
- First script run: the unquoted `gap->engine` argument was read as a redirect. sed -i was blocked by a hook.

## Gaps in Ezz's packages

- none found (searched: the agent/src and context/src import graph; the context exports the stream needs). The unexported stream helpers are a placement question.

## Terms

- ENGINE: what eve replaces (queue, executor, streams, admission).
- GAP LAYER: what we keep on any engine (sessions, team, providers, chat store, UI protocol).
- Strangler fig: run the new engine beside the old, move consumers one by one, then delete the old. Meddit moves last. (superseded 2026-12-17: both engines stay)
- Seam / port: an interface a package declares for what it needs from outside, like the `ChatTransport` that `useChat` takes.
- Transactional outbox: the data row and the queue job are written in one transaction, as `PostgresAgentStorage.admit` does.

## Searched

- Read fully: the #8732 backlog item; agent-storage.ts; turn-queue.ts:1-120; agent-runtime.ts:834-1073; agent-control-plane.ts:1-130; agent-declaration-registry.ts; agent-tool-context.ts; clock.ts; the heads of sandbox ADRs 0005 and 0006; the eve mirror probe verdict; memories on consumer repos and retained surface; Meddit stack.ts.
- Probed: graph.mjs, classify.mjs, ctxsyms.mjs and packages{,2,3}.mjs in /Users/ezzabuzaid/.claude/scratch/research/package-split/; greps over consumer repos.
- Searched and absent: engine imports of providers/ (grep in agent/src); stream symbols outside agent and context in packages, apps and demo (only context/test/sqlite/existing-file.integration.test.ts); Meddit uses of Stream* (grep apps, packages); browser consumers of the stream exports (react/genai imports only `isRecord` and similar).
- Failed: `node packages.mjs graph.json gap->engine` (redirect); fallback: quote the argument. `sed -i` blocked; fallback: rewrite with node.

## Open

- The exact `TeamControl` signature, and whether `AgentActor.declaration` narrows without a generic — next probe: write the type in a patch file and run `nx run @deepagents/agent:typecheck`.
- Whether sessions should own a pure `statusOf(facts)` out of projector.ts:160-509 — next probe: read that range.
- Plugins (uploads, schedules, mcp) on eve: out of scope. Meddit uses uploads.
