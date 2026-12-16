# Regenerate is a compaction strategy that drops the marked exchange in the same session

Status: accepted by Ezz on 2026-12-16 (#8794 step 0 paper review: all ten ADRs approved).

Update 2026-12-16 (#8799): R2 is ruled — no old Meddit chat is imported into eve. Route A, the fork, kept below only for that import, now has no use; route B stands as decided.

Update 2026-12-17 (#8799 step 4b): Open G1 is probed. eve 1.16.0 stores each person's message in `ctx.history` as `{ kind: 'user', metadata: { 'eve.turn': 'turn_<n>' }, role: 'user', content }`; the model's and the tools' messages carry no metadata. So the strategy finds the marked turn's user message by `metadata['eve.turn']` and drops it and everything up to the next `kind: 'user'` message, as the decision says; the text-matching fallback is not needed. `metadata` is in neither `StoredHistoryMessage`'s type nor eve's docs, so the strategy reads it through a runtime check, and the regenerate test pins it on every eve bump (R3). Probe: a scratch `eve dev` app on the local world whose strategy logged `ctx.history` before each model call of a tool turn and a second turn.

## Context

eve 1.16.0 has no regenerate, edit or rewind of history; its own AI SDK bridge answers `regenerate-message` with `400 Message regeneration is not supported on durable eve sessions` (probe-regen, route C). Our UI regenerates today (`engine.rewind`), and the AI SDK's `useChat().regenerate()` sends `trigger: 'regenerate-message'`.

probe-regen ran two routes on two processes:

- A, a fork: a new session seeded with `history`. It works, but the session id changes and the session's state, sandbox files and remembered approvals are lost.
- B, in place: an `experimental.compaction` strategy drops the previous exchange when a mark exists, and the route re-sends the last user text to the same session. The id, state, sandbox files and remembered approvals are kept. The stream still holds the superseded turn and a compaction record, so the history loader hides the old turn.

eve's contract for a strategy (`eve/experimental/compaction`, `experimental/compaction.md`): one strategy per agent, `(ctx, below) => history | undefined`, asked before every model call including a retry; `below()` is eve's own compaction; a strategy that throws or returns a history that fails eve's checks fails the compaction and leaves the history as it was; in development and tests eve fails a strategy that changes what it returned. The API is experimental.

## Decision

- Route B. `regenerateCompaction(marks, inner?)` returns one `CompactionStrategy`. With a mark for `ctx.session.id`, it drops the marked exchange from `ctx.history` and returns the rest; otherwise it returns `inner(ctx, below)`, or `below()` when `inner` is absent.
- The mark names the superseded turn (`mark(sessionId, { turnId })`), not a boolean, and the strategy does not consume it. When the marked exchange is no longer in `ctx.history`, the strategy has nothing to drop and falls through to `inner` or `below()`. So a retried model call or a failed compaction leaves the mark to act again, and a repeat call changes nothing. The mirror deletes the mark when it commits the compaction record of that session (ADR 0006).
- This tightens the plan's `take(sessionId): Promise<boolean>`: a take before eve records the compaction loses the mark when the compaction fails, and the re-sent user text is then answered on top of the old exchange.
- Whether the strategy can find the marked turn's messages in `StoredHistoryMessage[]` is Open G1. If it cannot, the mark holds the superseded user text and the strategy drops the last exchange whose user text matches.
- The channel's regenerate route marks, then re-sends the last user text (ADR 0008).

## Enforcement

Step 4b: a regenerate after a tool turn keeps the session id, a `defineState` write, a sandbox file and an `once()` approval (the probe's four checks), and the session read shows one answer, not two. A failed-compaction test: the first strategy call throws, the retry drops the exchange once. ADR 0003's boot test runs both on every eve bump (Open R3).

## Alternatives

- Route A, the fork: loses everything per session; kept only for importing old Meddit chats (Open R2).
- A boolean mark taken once (the plan): loses the mark on a failed compaction, as above.
- `clear()` and re-send the whole history: clears every message, not the last exchange, and runs a second compaction path.

## Consequences

- Our compaction can only run as `inner`, since eve takes one strategy per agent. Whether `@deepagents/compaction` (kept, owner decision 4) offers an eve `CompactionStrategy` is Open X2.
- The superseded turn stays in eve's append-only stream; only our projection hides it.
