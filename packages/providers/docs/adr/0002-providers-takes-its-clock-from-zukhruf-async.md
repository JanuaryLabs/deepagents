# Providers takes its clock from @zukhruf/async

Status: accepted by Ezz on 2026-12-16 in the paper review (#8732): `@zukhruf/async`'s `WallClock`, over a strike-2 copy of the engine's `Clock`.

## Context

`ClaudeAccountsOptions.clock` is typed by the engine's `Clock` (`packages/agent/src/clock.ts:2`, `{ Date: { now(): number } }`), imported at `providers/claude/accounts.ts:4`. That import is the only edge from providers to the engine. `Clock` itself is not exported by `@deepagents/agent`; callers pass `globalThis` or a fake clock, and only the shape matters. The accounts read only `clock.Date.now()`.

`@zukhruf/async` already declares the wall-time reader: `WallClock extends Clock` with `Date: { now(): number }` (`node_modules/@zukhruf/async/dist/clock.d.ts:22`). `@deepagents/agent` already depends on `@zukhruf/async`.

## Decision

- `@deepagents/providers` declares no `Clock` of its own. `ClaudeAccountsOptions.clock` is typed `Pick<WallClock, 'Date'>`, with `WallClock` imported as a type from `@zukhruf/async`: the one member the accounts read.
- `@deepagents/providers` takes `@zukhruf/async` as a runtime dependency.
- No copy, so no ledger and no backlog item for a third consumer.

## Alternatives

- Copy the engine's one-line `Clock` into providers, as a strike-2 copy with a ledger: rejected. Ezz's own packages come first, and `@zukhruf/async` already holds this knowledge.
- Import the engine's `Clock`: providers may not import `@deepagents/agent` (sessions ADR 0001).

## Consequences

- No caller sees a change: `Clock` is not a public name, and `globalThis` and `createClock()` of `@sinonjs/fake-timers` satisfy `Pick<WallClock, 'Date'>` as they satisfy `Clock`.
- The engine's own `Clock` in `packages/agent/src/clock.ts` stays as it is in this move; moving it onto `WallClock` is a separate item.
