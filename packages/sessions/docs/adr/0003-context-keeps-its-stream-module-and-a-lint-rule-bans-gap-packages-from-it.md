# Context keeps its stream module, and a lint rule bans gap packages from it

Status: accepted by Ezz on 2026-12-16 in the paper review (#8732). Spans `@deepagents/sessions`, `@deepagents/team` and `@deepagents/providers`.

Update 2026-12-17 (owner ruling): our engine is never deleted, and eve does not take it over; both stay. The stream stays in `@deepagents/context` for good, and the lint ban stays.

## Context

`packages/context/src/lib/stream` (the stream stores, `StreamManager`, the polling and Postgres-notify change sources) is engine: eve replaces it. It sits in `@deepagents/context`, which every gap package depends on, and its symbols reach the gap layer through the context barrel. 4 of the 16 gap → engine edges went that way (`session-read.ts:3`, `projector.ts:8`, `agent-residency.ts:1`, `agent-status-projector.ts:4`).

No context module imports `lib/stream` except the barrels (`index.ts:29-36`, `browser.ts:38-39`). The owner kept `StreamManager.monitorCancellation` and `listRunningStreamIds` in #7363 ("Keep all", 2026-12-16).

Moving the stream into the engine now gains no direction: the engine already depends on context. It would also need 3 context helpers context does not export (`postgres-notify-change-source.ts:8`), and `bigintColumn` would become its third copy (the second is `packages/text2sql/src/lib/fs/columns.ts:11`), which the Rule of Three would then make an extraction.

## Decision

- `lib/stream` stays in `@deepagents/context` during the split, with its exports unchanged.
- An ESLint rule bans the stream symbols in the three gap packages: `no-restricted-imports` with `importNames` on `@deepagents/context` (`StreamManager`, `StreamStore`, `StreamData`, `StreamStatus`, `StreamChange`, `StreamChangeSource`, `PollingChangeSource`, `PostgresNotifyChangeSource`, `PostgresStreamStore`, `SqliteStreamStore` and their option and event types), scoped by `files` to `packages/{sessions,team,providers}/src/**`.
- nx scope tags cannot carry this ban: they forbid a whole project, and the gap packages need the rest of context.
- The stream is deleted with our engine, when eve takes over, not before.
- Live since #8732 step 7: the ban is a `no-restricted-imports` block in the root `eslint.config.mjs`, scoped by `files`, and it covers `@deepagents/context` and `@deepagents/context/browser`.

## Consequences

- Cut 7 of ADR 0001 removes the one source use (`session-read.ts:3`) before sessions moves; the other three files stay in the engine.
- The lint rule lands in step 7 of #8732, after the moves, so it checks the moved code.
