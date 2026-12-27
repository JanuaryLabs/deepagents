# No SessionOperations port and no boss-free storage before a second engine

Status: accepted by Ezz on 2026-12-16 in the paper review (#8732).

Update 2026-12-17 (#8799 step 4b-a, 13ec83dd): the eve host is the second engine this ADR waited for. As the migration plan rules, it still gets no SessionOperations port: @deepagents/eve's SessionMirror holds its own session verbs, and its delete is a second copy of AgentRuntime's delete saga, recorded as strike 2 (#8856). It never reaches strike 3: step 10 of #8799 deletes the old engine's copy, so there is nothing to extract.

Update 2026-12-17 (owner ruling): there is no step 10. Both engines stay, and Meddit stays on the old one. The delete-saga copy stays at strike 2 and ends only by extraction at a third consumer (#8856). No SessionOperations port now rests on two lasting implementers, each with its own session verbs.

Update 2026-12-27 (#9065 step 10): `PostgresAgentStorage` has no `install` and no `open`, so the Context's "`install` needs no pg-boss; only `open` takes boss" is no longer true. The constructor takes the `PgBoss`, and `initialize()` makes the tables and the queues. A deploy step builds a storage with a started `PgBoss` and awaits `initialize()`, or, with no pg-boss, calls `provision()` of each store. The decision stands: there is no boss-free storage.

## Context

Two seams look tempting during the split.

A `SessionOperations` port: an interface for list, read, rename, archive, unarchive and delete, so the HTTP session routes could run over either engine. Today it would have one implementer, `AgentRuntime`. Delete and archive are sagas (`agent-runtime.ts:834`, `:934`): mark in the directory (gap), stop live work (engine), purge (gap). eve's delete differs: our copy of the session plus eve's `end`. The shape of the second implementer is unknown until the eve host exists.

A boss-free storage composition: `PostgresAgentStorage` bundles pg-boss with the chat store. `install` needs no pg-boss (`postgres-agent-storage.ts:146`); only `open` takes boss. `admit` writes the gap stores and the engine's queue in one transaction, a transactional outbox in the engine → gap direction. A storage without pg-boss has no caller today.

## Decision

- No `SessionOperations` port. `AgentRuntime` keeps the session operations as engine orchestrations that call this package's `AgentDirectory`, stores and functions. `setSessionTitle` and `listHistory` delegate to sessions.
- No boss-free storage composition and no cut of `PostgresAgentStorage`. It stays in the engine and builds this package's tombstone store and team's mailbox store, as it does today.
- Both are built when the eve host exists and gives a second implementer, designed from both, not from ours (Rule of Three; Stable Dependencies: a port shaped by one host).

## Consequences

- The HTTP plugin splits into `session-routes.ts` and `turn-routes.ts` inside the engine (step 6), behind the same `@deepagents/agent/http` export. On eve, the session routes are rehosted over the mirror's registry.
- When eve arrives, the delete saga is written a second time for eve's lifecycle; that is the moment to count and extract.
