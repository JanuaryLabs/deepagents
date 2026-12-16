# The team package owns the Codex collaboration tools and the mailbox

Status: accepted by Ezz on 2026-12-16 in the paper review (#8732), with `StaleTurnError` and `MessageIdReusedError` kept in the engine.

## Context

The owner ruled on 2026-12-16 (#8732 DECIDED): team behavior on eve is decided at migration time. The split keeps the Codex team and mailbox as their own gap-layer package, able to sit on eve's native tasks or on the ~90-line Codex emulation.

Today the team lives in `packages/agent/src/collaboration`, with its mailbox in `mailbox/` and its fork and wire schemas in `control-plane/`. Three of its files reach the engine (sessions ADR 0001, cuts 1 to 3). `MailboxCoordinator` pushes turns into the queue (`coordinator.ts:147`), so it is engine; the mailbox stores only store communications.

## Decision

`@deepagents/team` owns:

- `Team`, its capabilities (`Spawning`, `DirectMessaging`, `Supervision`, `Waiting`), tool exposure (`DirectTools`, `CodeModeTools`), `ToolNamespace` and `WaitBounds`;
- the seam: `TeamControl`, `AgentActor`, `AgentToolContext`, `SpawnAgentInput`, `SpawnAgentOutput` (ADR 0002);
- Codex's `list_agents` wire shape: `ListedAgent`, `ListedAgentStatus` and their schemas, moved out of the engine's `agent-status-projector.ts`;
- the mailbox stores (`MailboxStore`, Postgres, SQLite) and the inter-agent communication types;
- the history forker (`AgentHistoryForker`, `ForkTurns`);
- `AgentThreadLimitError`, the team's concurrency limit.

`MessageIdReusedError` and `StaleTurnError` stay in the engine: only the engine's enqueue throws them (`agent-control-plane.ts:156`, `:223`), only the HTTP turn routes map them, and no team tool can raise them.

It depends on `@deepagents/sessions` for `ConversationId`, `AgentThread` and `AgentPath`, and on `@deepagents/context`. The engine keeps `AgentControlPlane`, `MailboxCoordinator`, `AgentResidency`, `AgentStatusProjector` and `AgentDeclarationRegistry`.

## Alternatives

- Fold the team into sessions: they change for different reasons, and the owner wants the team swappable on eve on its own.
- Keep the mailbox stores in the engine: the Codex emulation on eve needs a mailbox too, and the stores touch no queue.

## Consequences

- The team tools reach the engine only through `TeamControl`.
- The team and mailbox tests that drive `AgentRuntime` stay in the engine; three mailbox store tests move.
