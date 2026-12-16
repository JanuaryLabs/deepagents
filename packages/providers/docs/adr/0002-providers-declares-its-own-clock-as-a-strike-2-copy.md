# Providers declares its own Clock, as a strike-2 copy

Status: proposed for review (#8732, 2026-12-16). An alternative that avoids the copy is open for the owner's ruling (below).

## Context

`ClaudeAccountsOptions.clock` is typed by the engine's `Clock` (`packages/agent/src/clock.ts:2`, `{ Date: { now(): number } }`), imported at `providers/claude/accounts.ts:4`. That import is the only edge from providers to the engine. `Clock` itself is not exported by `@deepagents/agent`; callers pass `globalThis` or a fake clock, and only the shape matters.

The engine keeps `clock.ts` for its own five users (`agent-runtime.ts`, `agent-turn-executor.ts`, `compaction.ts`, the conversation scheduler and its plugin entry).

## Decision

`@deepagents/providers` declares its own `Clock`, the same one line, in `src/clock.ts`, not exported. This is strike 2 of the same knowledge, so:

- the ledger [copied-from-agent-clock.md](../copied-from-agent-clock.md) names the source, the copy, what changed and why;
- a backlog item waits for a third consumer (`--until "a third consumer"`), filed by the main session, with the interim rule: mirror every change in both copies and name both files in the commit.

## Alternative, open for ruling

`@zukhruf/async` declares `WallClock`, whose `Date: { now(): number }` is this shape (zukhruf `packages/async/src/clock.ts`, `WallClock extends Clock`). `@deepagents/agent` already depends on `@zukhruf/async`. Typing the option as `Pick<WallClock, 'Date'>` leaves no copy at all and no ledger, and no caller sees a change, since `Clock` is not a public name. The house rule "Ezz's own packages first" favours it; the brief for this paper asked for the copy. The owner rules on which.

## Consequences

- With the copy: two one-line types that must stay equal until a third place needs a wall clock reader, then they move onto one shared type.
- With `@zukhruf/async`: providers gains a dependency it does not have today, and the engine's own `Clock` could follow it later (a separate item, not this move).
