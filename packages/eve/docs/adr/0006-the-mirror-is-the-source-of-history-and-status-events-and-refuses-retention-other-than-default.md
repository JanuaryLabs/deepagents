# The mirror is the source of history and status events, and refuses retention other than default

Status: accepted by Ezz on 2026-12-16 (#8794 step 0 paper review: all ten ADRs approved).

Update 2026-12-16 (#8799 step 3): step 3 built the registry, the lines, the leader and the status feed. Where it differs from the text below:

- The mirror opens with `SessionMirror.open({ pool, client, schema? })` after the host applies `SessionMirror.declaration(schema)` with `rows: 'keep'` and runs `PostgresStore.install` of `@zukhruf/mutex/postgres` on the same schema, as every Postgres store of the repo opens (schema-drift check, no DDL), rather than a constructor.
- It takes no `store` and no `tombstones` yet: the chat-store projection (and with it the head message, so `waitingOnApproval` and `waitingOnUserInput`, and the `child` progress of a change) is not built. The feed carries `change` events decided from `turn.started` and `turn.settled` (`cancelled` as `interrupted`); `turn.paused` decides nothing yet.
- `$retention` is read from `workflow.workflow_runs.attributes` (Open R8 not probed), so the mirror's pool must reach the world's database. A run with no `$retention` attribute keeps its data: that is how eve records `"default"` (probe-mirror, point 4).
- The fencing token is checked per session: each line's transaction sets the session row's epoch only when it is not above the term's, so commits of different sessions do not queue on one row.
- A child whose retention is not `"default"` makes `run` reject with `RetentionNotDefaultError`; only a root refusal is tested.
- The cursor stored is eve's `meta.next` when a reader gives it, else the line plus one, as eve's `SessionEventMeta` asks.
- The parity test against the old projector is not written: ADR 0001 says the two engines never import each other "in source or tests", which a test in this package that runs `@deepagents/agent` would break.

Update 2026-12-17 (#8799 step 3b): the chat-store projection, the session read, `child` progress, the subagent retention test and the status parity are built; the second, third and last bullets above no longer hold. Where it differs from the text below:

- `store` is a `PostgresContextStore` and `tombstones` a `PostgresDeletedConversationStore`, both on the pool's database, not the abstract `ContextStore` and `DeletedConversationStore`: each line's projection commits in the line's transaction through their `bind(tx)`, which only the Postgres stores have.
- The mirror has a public `read(conversation)` (sessions' `projectSession` over the chat's chain and a mirrored `eve_mirror_turns` table, with the decided status and the thread's `archivedAt`), so the channel's session route and the tests read through it. The registry rows gained `tree_id` (the root's chat id), and `chat_id` is unique.
- Each eve turn is one assistant message whose id is `AgentTurnId.fromRequest(conversation, "<sessionId>:<turnId>")`; its first consumed user delivery is the user message `"<sessionId>:<turnId>"`, so `projectSession` groups them unchanged. A later delivery the same eve turn consumes becomes a user message of its own, which `projectSession` reads as a turn with no status row (`completed`). Text and reasoning parts come from `content.completed` with an inline value; tool parts are `tool-<capability name>` from `call.requested` (control calls left out), `approval-requested` from an approval `interaction.opened`, `approval-responded` from its `interaction.settled`, and `output-available`, `output-denied` or `output-error` from `call.settled`. File parts need a public URL.
- The status is decided once per line, from the line's last deciding event: `turn.started`, `delivery.consumed`, `call.started` and `model.requested` mean running (eve announces no resume after `turn.paused`); `turn.paused` decides from the head with no last turn; `turn.settled` from the head and its outcome. A question (`ask_question`) leaves its call `input-available`, which sessions reads as `waitingOnUserInput`; so does any call still running while a turn waits.
- The root's `AgentThread` is written at its `session.started`, named by eve's `runtime.agentName` (else `agentId`); a child's path is the parent's path plus the child's session id, and its declaration name is `child.opened`'s `name`. `child` progress has no activities: eve records none.
- A tombstone makes `register` and `read` throw `ConversationNotFoundError`; a line of a tombstoned tree only ends the session's follow. The mirror writes no `deleted` event: the delete route (step 4b) owns it.
- The parity test is two tests with one literal sequence, recorded as a strike-2 copy: `test/mirror.integration.test.ts` here and `packages/agent/src/runtime/conversation-status/status-parity.integration.test.ts` for the old engine, since ADR 0001 forbids either importing the other.

Update 2026-12-17 (#8799 step 4b-a): the mirror gained the session operations the channel and regenerate need, and the two open points of step 4b are probed. The step 3b bullet "the mirror writes no `deleted` event" no longer holds. Where it differs from the text below:

- New calls: `agentTurnId(conversation, sessionId, turnId)` is exported, so the channel's 202 and `…/turn/:turnId` use the id `read().turns` uses. `session(conversation)` gives the eve session id and the latest turn (eve's id, ours, the line of its `turn.started`, its status); `eve_mirror_turns` gained a `line` column for it. `turn(conversation, agentTurnId)` maps our id to eve's and throws sessions' `TurnNotFoundError`. `history(userId, { archived })` gives the old engine's `AgentHistoryItem` fields (`SessionHistoryItem`, a strike-2 copy of the type with its ledger). `archive`, `unarchive`, `rename(conversation, title)` and `delete` write every tree member's `AgentThread` (or the root's title) and the matching `archived`, `unarchived`, `titled` or `deleted` feed row in one transaction, and NOTIFY. `supersede(conversation, turnId)` moves the chat's active branch head back to the parent of the turn's user message, under the registry row's lock, so `read` shows the re-sent exchange instead of the superseded one. Every call throws `ConversationNotFoundError` for another owner or a tombstoned tree, as `read` does; the writes and `supersede` also for a subagent's chat, as the old engine's session operations do.
- `delete` is one transaction: each member's chat, lines and turns go, its tombstone is added and it gets a `deleted` feed row, subagents first and the root last. The registry rows stay, ended, so a line the leader commits meanwhile finds the tombstone and only ends its follow. It does not stop turns, sandboxes or mail, which eve and the channel own; the channel calls `cancel` before `archive` and `end()` after `delete`. It is strike 2 of the old engine's `AgentRuntime.deleteSession` saga, with its ledger on the method.
- The regenerate mark is one upserted row per session and the mirror never deletes it (owner's ruling): the mirror does not depend on regenerate's table. ADR 0007's "the mirror deletes the mark when it commits the compaction record" no longer holds.
- A root's `AgentThread` is written from its `session.started`, which eve records with the first send's line, not at `create()`. Until the mirror commits that line, `archive`, `unarchive` and `rename` throw a plain `Error` naming the missing thread, and `history` lists the root with no preview.
- Probe (a), a scratch `eve start` app with a custom channel on the Postgres world: `from(address).create({ auth })` resolves in 66 ms with the `workflow.workflow_runs` row already written (`status: 'pending'`, eve's attributes, no `$retention`), and `mirror.register` right after it, before any send, succeeds. The order "`create`, `register`, then `send`" stands.
- Probe (b), same app: `send` resolves in 8 to 19 ms with a `Delivery` (`sessionId`, `deliveryId`) and no turn id. On an idle session, `delivery.stream()` yields `delivery.admitted`, then `turn.started` (`cause.deliveryId`, `turnId`) and `delivery.consumed` (`deliveryId`, `turnId`) 5 to 150 ms after `send`. While a turn of one 4 s model call runs, a second message is not admitted until that turn settles (2.9 s after its send), with the default `steer` policy and with `queue`. Two messages that waited, both from the same principal, were consumed by one new turn; with no principal, each got a turn of its own. So the channel learns eve's turn id from its delivery's `delivery.consumed`, and for a message sent during a running turn only when that turn ends. To return the id in the 202, the route waits on `delivery.stream()` for its `delivery.consumed` and answers with `agentTurnId(conversation, sessionId, turnId)`, which holds the POST open for the rest of a running turn; and two queued messages can answer with the same turn id. Whether the 202 may come before the turn id is known is for step 4b-c to rule.

Update 2026-12-17 (#8799 step 4b-a2): the step 4b-a bullet on the root's `AgentThread` and the step 3b bullet "the root's `AgentThread` is written at its `session.started`" no longer hold, nor does `SessionHistoryItem`. Where it differs from the text below:

- `register({ sessionId, conversation, agentName })` writes the root's `AgentThread`, named `agentName` (the channel has it from eve's `describe()`), in the transaction that registers the session, and keeps a thread already there. `archive`, `unarchive` and `rename` work from `register` on, before the first send, and the projection writes nothing at `session.started`.
- `history` and `unarchive` give `AgentHistoryItem`, which moved from `@deepagents/agent` to `@deepagents/sessions` (`session-route-schemas.ts`) as the `GET /history` wire contract; the strike-2 copy is gone.

Update 2026-12-17 (#8799 step 4b-c3): the channel's contract gaps needed four mirror changes. Where they differ from the text below:

- `subscribe(signal)` resolves once it has run `LISTEN` and taken its xmin snapshot, and returns the feed; a row committed after it resolves is fed. Before, the generator subscribed on its first read, so `/events` could write `ready` before it listened: a test that renames right after `await subscribe()` hung on the old shape and passes now.
- `session(conversation)` carries the tree root's `agentName` and `archivedAt`, so the channel reads the archive mark per send without the whole chain, and refuses a chat another agent registered on a shared mirror schema. `history(userId, { archived, agentName })` lists only that agent's roots.
- A message-id map, `eve_mirror_messages` (`message`, `admit`, `consumed`): per person's message the channel sent, the client's message id, a SHA-256 of its parts, eve's delivery id and, once consumed, eve's turn id. eve remembers idempotency keys but names no turn for a repeat, and forgets a key after 1,024 newer ones.
- `supersede(conversation, turnId)` only marks the turn on its registry row (`superseding`). The leader hides the exchange when it commits the session's next completed compaction (`context.settled`, `kind: 'compaction'`, `outcome: 'completed'`): in the line's transaction it re-parents the next person's message after the exchange onto the parent of the turn's user message, as the regenerate strategy drops the exchange from eve's history, and clears the mark. A compaction that fails records nothing (probed: eve settles the model call and the turn `failed`, with no `context.*` fact), so the read keeps the exchange beside the failed turn; the mark waits for the next completed compaction, which the regenerate mark makes on the next message.

Update 2026-12-17 (owner ruling): the old engine is not deleted, so `runtime/conversation-status/**` and the session operations of `AgentRuntime` stay, and the parity test stays two copies.

Update 2026-12-17 (#9101, 21d74df0): the host no longer passes `store` and `tombstones`. `SessionMirror.open({ pool, client, schema? })` opens the context store, the tombstone store and the leader lock itself; the host still applies their declarations (`PostgresContextStore.declaration`, `PostgresDeletedConversationStore.declaration` and the mirror's) before it opens the mirror.

Update 2026-12-25 (#8946): the mirror holds an outbox, so a send and its record no longer race. Where it differs from the text above and below:

- `eve_mirror_outbox` holds at most one open send per session: its idempotency key, the message with its digest, and the line after eve's tail. The channel writes it before the send (`admit`), reads what was never acknowledged (`outgoing`), and acknowledges it after the send (`sent`). The step 4b-c3 bullet on `eve_mirror_messages` still holds, but `sent` writes that row, not `admit`.
- Before, the channel recorded the message after eve had it. A leader that committed the consumed line first projected the message without its `metadata.uploads`, and nothing repaired it. `sent` takes the registry row's lock, which the leader's commit of a line takes too: either that commit finds the uploads, or `sent` finds the stored line and puts them on the projected message.
- `delete` also removes the tree's rows of `eve_mirror_messages` and `eve_mirror_outbox`, which hold a person's text and file names.
- A database made before this has no `eve_mirror_outbox`: `open` throws `SchemaDriftError` until the host applies `SessionMirror.declaration(schema)`, which adds the table and rebuilds no other. A message already stored without its uploads stays so.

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

## Update 2026-12-17 (#8799 step 5)

The team (ADR 0009) adds three calls and one write to the mirror:

- `registerChild` puts a team child, which is a detached root session with no `child.opened`, into its parent's tree before the child's first send. Its path is `parentPath.resolve(taskName)`, its chat id is its session id, and it runs the same retention check. A row in the new `eve_mirror_team_children` table marks it. Spawns of one tree take turns on the root's registry row, and a spawn is refused with `AgentThreadLimitError` once the tree's resident team children reach the cap.
- `thread(sessionId)` reads the `AgentThread` of any registered session; the team's tools build the actor from it.
- `members(thread)` reads every `AgentThread` of a tree; `list_agents` and target resolution use it.
- The inbox write: when the mirror commits a team child's `turn.settled` line, it enqueues `FINAL_ANSWER` in the parent's mailbox in that line's transaction. The mailbox is `@deepagents/team`'s `PostgresMailboxStore`, opened at first use on the mirror's schema. The message id is `<sessionId>:<line>:<index>`, so a line committed twice delivers once. The same transaction NOTIFYs `eve_team_mail:<schema>`. Codex forwards no interrupted child, so a cancelled turn delivers nothing.

## Update 2026-12-18 (#9168)

The leader runs in every eve process, through eve's instrumentation slot, not in a process the host starts beside `eve start`. `mirrorInstrumentation(mirror)` from `@deepagents/eve/mirror` is the default export of the host's `agent/instrumentation/mirror.ts`, with the memoized mirror its channel and team use. eve runs its `setup` once per server process, before the server listens: it opens the mirror, so an open that fails stops eve's startup, and starts `run`. `shutdown`, which eve awaits when the process stops, aborts `run` and awaits it. A `run` that rejects with `RetentionNotDefaultError` prints the error, sets exit code 1 and stops the process through eve's own SIGTERM path, as the separate process exited 1 before. The hosts' `mirror.ts` files and `test/mirror-process.ts` are gone. The Enforcement's "two processes with a leader change" is now an eve process killed mid-turn and restarted on its port: the restarted leader starts before its server listens and takes over from the stored cursor, with no event lost or repeated (`test/mirror.integration.test.ts`).

## Update 2026-12-25 (#9171)

After a follow that committed no line, whether it failed or just ended, the leader waits before it follows that session again: 500 ms, doubling to 30 s, with equal jitter; a committed line starts the waits over. The waits are the term's own memory, not stored: a new leader follows each open session once at once and then waits itself. So after a failure that eve's client does not retry itself, a session's copy can be about 30 s late.

## Update 2026-12-25 (#9373)

The lock store of `@zukhruf/mutex/postgres` has no install step any more (zukhruf #9184, mutex ADR 0048), so the `PostgresStore.install` of the step 3 update above is gone. The store makes its sequence, `zukhruf_mutex_tokens`, in its schema at its first operation (`acquire`, `tryAcquire` or `isHeld`). The host still applies the three declarations before it opens the mirror, and does nothing for the lock. `open` does not check the sequence.

The role of the pool needs `CREATE` on the schema at that first operation. For a role that may not create objects, the mutex doc names a deploy step: a role that may create runs one `isHeld` at deploy, and the app builds its database with `migrate: false`. The mirror and the channel build the lock's database themselves, without `migrate: false` and with no option for it, so that step does not serve them today.
