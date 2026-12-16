# Code copied from @deepagents/agent's clock

> Planned with the move (#8732, step 1). Neither file exists in `packages/providers` yet. If the owner rules for `@zukhruf/async`'s `WallClock` (ADR 0002), this ledger is deleted with the copy it describes.

`@deepagents/providers` reads the wall time through a `Clock` input, as zukhruf ADR 0004 requires for a package. The engine declares that type in `packages/agent/src/clock.ts`. Providers may not import the engine (sessions ADR 0001), so it keeps its own copy and does not share it yet.

The reason is the Rule of Three. It counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. The count says when, never the shape: the shared type is designed from the leading tools (`@zukhruf/async`'s `WallClock` is the first candidate) and the copies are forced onto it. Until then, a change in one copy is made in the other copy too, and the commit names both files. The backlog item that waits for a third consumer is filed with the move.

Paths on the left are in `packages/agent/src`. Paths on the right are in `packages/providers/src`.

## Copied without a change

| Source     | Copy       | What                                                                         |
| ---------- | ---------- | ---------------------------------------------------------------------------- |
| `clock.ts` | `clock.ts` | `export type Clock = { Date: { now(): number } };` with its one-line comment |

## Copied with changes

None.

## Not copied

Nothing else: the engine's other users of `Clock` stay in the engine and import the engine's copy.

## Knowledge shared with the engine

- A clock is a required input with no default: production passes `globalThis`, a test passes `createClock()` of `@sinonjs/fake-timers`.
- Only `Date.now()` is read. A copy that grows a timer member (`setTimeout`) is no longer this knowledge and moves to `@zukhruf/async`'s `Clock` instead.

## Who uses each copy

| Copy                              | Users                                                                                                                                                      |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/agent/src/clock.ts`     | `runtime/agent-runtime.ts`, `runtime/agent-turn-executor.ts`, `runtime/compaction.ts`, `plugins/conversation-scheduling/{index,conversation-scheduler}.ts` |
| `packages/providers/src/clock.ts` | `claude/accounts.ts` (`ClaudeAccountsOptions.clock`)                                                                                                       |

`codex/accounts.ts` reads `Date.now()` directly (lines 127, 171) and takes no clock; this copy does not change that.
