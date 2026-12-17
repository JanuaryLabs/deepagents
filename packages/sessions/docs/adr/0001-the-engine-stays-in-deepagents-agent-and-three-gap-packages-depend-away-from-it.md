# The engine stays in @deepagents/agent, and three gap packages depend away from it

Status: accepted by Ezz on 2026-12-16 in the paper review (#8732). Spans `@deepagents/sessions`, `@deepagents/team` and `@deepagents/providers`.

Update 2026-12-17 (owner ruling): eve is added beside our engine, and both stay. Meddit stays on our engine, and nothing is deleted. Two engines are now permanent, still with no engine interface between them.

## Context

The owner ruled on 2026-12-16 (#8732): split the monolith first. Two engines, ours and eve, exist only while migrating (strangler fig, Meddit last), never behind a permanent engine interface. The team must be able to sit on our engine or on eve's tasks or the Codex emulation; which one is decided at migration.

The engine is what eve replaces: `queue/**` (pg-boss), the turn executor, approval, interruption, settlement, sandbox idle stop, the turn outbox, admission, admitted messages and context's `lib/stream`. The gap layer is what we keep on any engine: the session directory, the chat store with branches and regenerate, the Codex team and mailbox, the sandboxes (`@deepagents/sandbox`, already split), the subscription providers and the UI protocol.

The import graph of `packages/agent/src` and `packages/context/src` (2026-12-16, `~/.claude/scratch/research/package-split/graph.mjs`) has 241 source files and 750 edges. The modules that belong to the gap layer had 16 edges into the engine: 12 direct and 4 that reach context's stream symbols through the `@deepagents/context` barrel. Placing each file in its right package leaves 8.

## Decision

`@deepagents/agent` stays the engine and keeps its name. Three new packages hold the gap layer:

| Package                 | Holds                                                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@deepagents/sessions`  | the conversation tree, turn ids, session errors, tombstones, session read, preview and title, the status event contract, approval predicates (ADR 0004) |
| `@deepagents/team`      | the Codex collaboration tools, the mailbox stores and communication types, the history forker, the `TeamControl` seam (team ADR 0001)                   |
| `@deepagents/providers` | the Claude and Codex subscription providers and accounts (providers ADR 0001)                                                                           |

The dependencies point one way:

```
@deepagents/agent (engine)
   ├─> @deepagents/team ──> @deepagents/sessions ──> @deepagents/context ──> @deepagents/sandbox
   ├─> @deepagents/sessions
   ├─> @deepagents/context, @deepagents/sandbox, @deepagents/elements, @deepagents/compaction
   └─> @deepagents/providers (devDependency: one engine test)
@deepagents/providers ──> @deepagents/context
```

No gap package imports `@deepagents/agent`, in source or in tests. `sessions` imports neither `team` nor `providers`. After the 8 cuts below the graph has no gap → engine edge and no cycle (`packages3.mjs`, probed).

The 8 cuts, done in the prepare steps (2 and 4 of #8732) before any file moves:

| #   | Edge today (under `packages/agent/src`)                                                | Cut                                                                                                                                        | Seam?             |
| --- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------- |
| 1   | `collaboration/agent-tool-context.ts:4` → `AgentControlPlane`                          | `AgentToolContext.controlPlane` becomes `TeamControl`, which `AgentControlPlane` implements; `AgentActor` narrows (team ADR 0002)          | yes, the only one |
| 2   | `collaboration/interrupt-agent.ts:7` → `agent-status-projector.ts`                     | `listedAgentStatusSchema`, `ListedAgentStatus` move to team                                                                                | no                |
| 3   | `collaboration/list-agents.ts:7` → `agent-status-projector.ts`                         | `listedAgentSchema`, `ListedAgent` move to team                                                                                            | no                |
| 4   | `providers/claude/accounts.ts:4` → `clock.ts`                                          | providers types the clock as `Pick<WallClock, 'Date'>` from `@zukhruf/async` (providers ADR 0002)                                          | no                |
| 5   | `runtime/conversation-status/projector.ts:22` → `TurnQueue`                            | the file splits: the status types and `withChildActivity` go to sessions; the projector, `conversationStatusOf` and the change source stay | no                |
| 6   | `projector.ts:26` → the approval predicates                                            | the three predicates move to sessions; the engine's `ApprovalController` imports them                                                      | no                |
| 7   | `runtime/session-read.ts:3`, `:7`, `:10` → `StreamStatus`, `TurnRef`, `isUserQuestion` | `SessionSource` speaks sessions' own words; the engine maps its streams and queue onto it                                                  | no (a data type)  |
| 8   | `control-plane/agent-turn-id.ts:5` → `turn-not-found-error.ts`                         | `TurnNotFoundError` moves with `AgentTurnId` to sessions (otherwise sessions → team, a cycle)                                              | no                |

`mailbox/types.ts` splits: `ConversationId` goes to sessions; the communication types and `MessageDeliveryModes` go to team.

The order of moves: 0 this paper and the nx scope tags; 1 move providers; 2 prepare sessions (cuts 5 to 8); 3 move sessions; 4 prepare team (cuts 1 to 3); 5 move team; 6 split the HTTP plugin into session routes and turn routes inside the engine; 7 the stream lint ban (ADR 0003). Each prepare step leaves no relative import outside the folder that moves, as the sandbox prepare did (sandbox ADR 0005, 3d506ca7).

## Enforcement

The direction is a check, not prose: nx scope tags, `scope:engine` on `@deepagents/agent` and `scope:gap` on the three packages, with a `moduleBoundaries` constraint in `eslint.config.mjs` that a `scope:gap` project depends on no `scope:engine` project. The repo already runs `moduleBoundaries` from `@zukhruf/eslint/nx` for `npm:public`. Live since #8732 step 7: the tags are in each package's `project.json`, and the constraint is in the root `eslint.config.mjs`. Because `@deepagents/agent` depends on all three gap packages, an import of the engine from a gap package is also a dependency cycle, which `@nx/enforce-module-boundaries` reports first.

## Alternatives

- A permanent engine interface that both engines implement: ruled out by the owner on 2026-12-16 and by the Rule of Three (one implementer today).
- Rename `@deepagents/agent` to an engine name: against the memory "@deepagents/agent IS Zukhruf" and ADR 0002; no direction gain.
- One gap package: sessions and team change for different reasons, and the team must be swappable on eve on its own (#8732 DECIDED). Providers has nothing to do with either.
- Move the team and mailbox integration tests with the code: they drive `AgentRuntime`, so they stay in the engine.

## Consequences

- A host on eve can take sessions, team and providers without loading pg-boss or the executor.
- Meddit takes all of it in one bump at the end: about 3 files and 4 import lines (`stack.ts`, `answer-rating.route.ts`, evals `answer.ts`). dynamic-subagents moves `stack.ts` at step 5.
