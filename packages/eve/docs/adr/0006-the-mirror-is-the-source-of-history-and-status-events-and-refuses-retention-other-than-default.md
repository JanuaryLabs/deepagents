# The mirror is the source of history and status events, and refuses retention other than default

Status: accepted by Ezz on 2026-12-16 (#8794 step 0 paper review: all ten ADRs approved).

## Context

eve 1.16.0 has no session list, no title, archive or delete route, and no cross-session feed (`channels/eve.mdx` route table; probe-mirror). Our UI needs all of them: `/history`, the session read, `/events` with `ConversationStatusEvent` (`@deepagents/sessions`).

eve's session stream is immutable and positioned: every event carries `meta.position { line, index }`, and eve documents `(sessionId, line, index)` as the key for ingesting a stream without duplicates. The probe-mirror worker followed each session from a stored cursor and wrote each whole line, its rows and the cursor in one transaction. It lost 0 and duplicated 0 events across SIGKILLs mid-turn, a cursor rewind to 0, and an outage that spanned a whole session.

It holds only with retention `"default"` on the root agent and on every subagent. Private sessions outside development request retention `0` by default; their run data is deleted when the run ends, and a read of an ended session then fails with `410 session_expired` (probed, `workflow-and-retention.md`). Retention applies per agent. With `"default"`, the world keeps data forever while the retention variables are unset (owner decision 3, ADR 0004).

eve's hooks are not a reliable feed: "eve doesn't retry a failed hook", and "after an interruption, eve doesn't run hooks again for events it already published" (`guides/hooks.md:151,206`).

AGENTS.md: design for several processes on any number of hosts, with ownership in the shared store.

## Decision

- `SessionMirror` is the only writer of our copy of eve sessions: the registry (the only session list), each line's rows keyed `(sessionId, line, index)`, the chat-store projection (`ContextStore`, so `projectSession`, preview, title and the hidden superseded turn of regenerate work unchanged), and the feed rows.
- The layer creates every root session itself: `from(address).create()` with no turn, `register`, then `send` (ADR 0008). The mirror learns children from `child.opened`.
- `register` and `child.opened` read the run's `$retention` and throw `RetentionNotDefaultError` unless it is `"default"`. Whether the read goes through the World API or the `workflow.workflow_runs` table is Open R8.
- Ownership is in the shared store. `run(signal)` campaigns with `@zukhruf/mutex`'s `MutexElection` on its Postgres store; while one process's term lasts, it follows every open session; each transaction writes under the term's fencing token, so a leader that lost its term cannot advance a cursor. Every process runs `run`; one leads.
- The status events come from sessions' `decideConversationStatus(facts)`. The mirror builds `ConversationStatusFacts` from the line's facts (a running turn, the head message, the last turn's status) and writes a feed row when the decided status changes; `turn.settled cancelled` maps to the turn's cancelled status. The producer is ours; the contract is sessions'.
- `subscribe(signal)` reads the feed table on any process, from a gap-safe cursor (bigserial ids commit out of order across transactions; the cursor reads only below the oldest in-flight id), woken by `LISTEN`.
- The reader is `eve/client`'s `Client`, as probed. In-process `eve/server` `sessions.attach` replaces it if Open M3 says the positions match.

## Enforcement

Step 3: the probe-mirror SIGKILL scenario as a test (0 missed, 0 duplicated) on two processes with a leader change; a parity test where scripted turns give the same status-event sequence from the old projector and the mirror; a retention refusal test for a root and for a subagent. ADR 0003's boot test runs it on every eve bump.

## Alternatives

- Push, through a channel's `committed(line)` handler or a hook: hooks are at most once after an interruption; whether channel handlers share that rule is Open M2. Pull is the probed route.
- One lock per session (a `@zukhruf/mutex` key per session id): the Postgres store holds a session-level lock per key, a connection each, and sessions stay open 30 idle days. One elected leader holds one. Whether one leader keeps up is Open M1; sharding by a hash is the next design if it does not.
- A single mirror process configured by the deployment: a host-shaped design, ruled out by AGENTS.md.
- Read eve's run data on demand instead of copying it: no list, no feed, and the copy is what survives an outage.

## Consequences

- The world's default retention (forever) is the mirror's outage budget, so the budget is unbounded by the owner's ruling.
- Delete hides and purges our copy and ends the eve session; eve keeps its run data, since it has no delete API.
- `runtime/conversation-status/**` and the session operations of `AgentRuntime` are deleted with the old engine; the delete saga's eve copy is strike 2 (ADR 0001).
