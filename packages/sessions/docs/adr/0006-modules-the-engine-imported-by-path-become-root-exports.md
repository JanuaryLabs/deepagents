# Modules the engine imported by path become root exports

Status: accepted by Ezz on 2026-12-16 in the paper review (#8732). Applies to `@deepagents/sessions` and `@deepagents/team`.

## Context

The engine imports many moved modules by relative path today, without `@deepagents/agent` exporting them: `AgentDirectory`, `AgentTurnId`, `SessionTitles`, `projectSession`, the approval predicates, the tombstone stores, `AgentHistoryForker`, the `listedAgent*` schemas and others. After the move the engine imports them from another package, so that package must export them.

In sessions, 26 of 50 exports were not public before; in team, 11 of 40 (`TeamControl`, `AgentActor` and `AgentToolContext` among them).

## Decision

They become root exports of their package, documented in its README, with the same names.

## Alternatives

- An `./internal` subpath for the engine: it is still public on npm, so it hides nothing and adds a second import for the same package. Rejected.
- Keep the modules in the engine: each one is a session or team fact the gap layer needs on eve too (ADR 0004, team ADR 0001). Rejected.
- Make the engine pass them in through options: a seam for every function, with one implementer each. Rejected (ADR 0005's reasoning).

## Consequences

- The public surface grows by 37 names across the two packages. Each is a fact of its domain that a second engine also needs, so it passes the zero-consumer test.
- A later dead-code sweep treats them as used by the engine, not as caller-less exports.
