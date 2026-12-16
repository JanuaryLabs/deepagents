# Sessions owns the conversation tree, the session read and the status contract

Status: accepted by Ezz on 2026-12-16 in the paper review (#8732). Whether the status decision moves here stays open (README, Open): a typecheck probe in step 2 settles it.

## Context

On eve, the gap layer still needs a session list, a session read, archive, rename, delete with tombstones, and the `/events` feed (#7360 probe: eve has no session list or delete; its cursor mirror produces the feed). Those facts are about sessions, not about how a turn runs.

Today they sit beside engine code in `control-plane/`, `runtime/` and `mailbox/`. Reading the code (2026-12-16) split each mixed file:

- `ConversationStatusProjector` reads queue activity and streams (`projector.ts:235`), so it is engine. Only its event types are a session contract.
- `AgentControlPlane` and `MailboxCoordinator` push turns into the queue (`agent-control-plane.ts:184`, `:316`; `coordinator.ts:147`), so they are engine.
- The approval predicates are pure functions over a `UIMessage` (`approval-controller.ts:30`, `:42`, `:55`); `ApprovalController` drives continuations, so it is engine.
- `projectSession` is already a pure function over a `SessionSource` (`session-read.ts:78`).

## Decision

`@deepagents/sessions` owns:

- the conversation tree: `ConversationId`, `AgentThread`, `AgentPath`, `AgentDirectory`;
- turn ids: `AgentTurnId`, `agentTurnIdSchema`, `conversationNamespace`;
- the session errors and `assertConversationOwner`;
- the tombstones and their Postgres and SQLite stores;
- the session read, preview and title, the model-only content kinds and attached uploads;
- the status event contract, child activity, and the three approval predicates.

The engine keeps every producer and every operation that touches live work: the status projector and its change sources, `conversationStatusOf`, the session operations of `AgentRuntime` (list, read, rename, archive, unarchive, delete), and the HTTP session routes. It calls this package for the facts.

## Consequences

- An engine on eve builds the same `SessionSource` and emits the same `ConversationStatusEvent` from its own data, and the UI and the HTTP contract stay as they are.
- Whether the status decision itself (facts → `ConversationStatus`) belongs here is open; the README names the probe.
- `SessionTitles` brings `@zukhruf/async` and a model call (the AI SDK's `generateText`, with context's `AgentModel` and `ContextStore`) into this package. A title is a session fact on any engine, so it stays with sessions.
