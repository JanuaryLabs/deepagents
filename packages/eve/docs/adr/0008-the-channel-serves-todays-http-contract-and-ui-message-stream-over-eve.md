# The channel serves today's HTTP contract and UI-message stream over eve

Status: accepted by Ezz on 2026-12-16 (#8794 step 0 paper review: all ten ADRs approved).

Update 2026-12-16 (#8799): R1 is probed and ruled ([probe](../../../../docs/research/eve-migration-2026-12/probe-r1-ui-stream.md)). The translator carries text, reasoning, tool parts, approvals and `data-*` parts; the stream drops provider `source-*` parts, UI `providerMetadata` and the output token split, for which eve has no event. The decision below stands.

Update 2026-12-17 (#8799 step 4b-a): the delete saga's strike-2 item is #8856, waiting for step 10 (the old engine's deletion), not for a third consumer.

Update 2026-12-17 (#8799 step 4b-c part 2): the turn side of `@deepagents/eve/channel` is built: `POST /session/:sessionId`, `GET /session/:sessionId`, `…/stream`, `…/cancel`, `…/turn/:turnId`, `…/turn/:turnId/cancel`, `/info` and `/health` (`test/channel.integration.test.ts`). Where it differs from the decision below:

- Regenerate is the built `regenerate()` of `/regenerate` (ADR 0007, update 4b-b): it marks the latest turn, supersedes it in the mirror and re-sends that turn's message, its text and its files, not "the last user text". It refuses, as `409 zukhruf/session-regenerate-refused`, a conversation with no turn, a running latest turn, and a latest turn the last regenerate already superseded (the mirror can lag the re-sent turn). Every send and regenerate of one session runs under a `@zukhruf/mutex` Postgres lock, so two regenerates at once give one answer and one 409.
- The options are `deepagentsChannel({ pool, schema?, mirror, marks, auth })`: `pool` holds the lock, and `mirror` is a function the channel calls once on the first request, so `eve build` loads the channel without a database.
- A new conversation is `from(address).create({ auth })`, then `mirror.register` with `describe().name`, the agent's own name, then the send. Every later call reaches the session through `attachSession(mirror.session(...).sessionId)`, the registered session, not `from(address)`. A chat id the registry holds for another user is a 404, and the session eve made for it is ended.
- The 202 names the turn once `delivery.consumed` does: 191-272 ms on an idle session, and after the running turn (4.3 s behind a 4 s turn). eve ignores a send whose idempotency key (the message id) it remembers and names no turn for it, so a retried submit answers `409 zukhruf/session-delivery-started-no-turn`, where the old engine answered its turn id again.
- The stream reads eve, not the mirror alone: from the last delivery eve admitted at or after the mirror's latest turn (an approval's answer or the next message), else that turn's start. A turn the 202 named is streamed even before the mirror records it. The message id is our turn id, the id of the read's assistant message.
- The turn status is `{ sessionId, turnId, status, error? }` with sessions' `SessionTurnStatus`; the old engine's `startedAt` and `finishedAt` have no mirror column. `/info` answers `{ root, agents: [{ name, tools }], capabilities: { chat } }` from `describe()`; it has no model or subagents, and the other capabilities come with the session routes (step 4b-d).
- The mirror's own eve client must read every session: the sessions belong to their people, so a host admits the mirror's principal with the eve channel's `sessionAccess` (the test fixture does).
- An approval answer is `respond()` with eve's `approve`/`deny` per `approval-responded` part. Client tools and elements in the body are accepted and not passed to eve.

Update 2026-12-17 (#8799 step 4b-d): the session side is built: `GET /history?archived=`, `POST …/archive`, `…/unarchive`, `…/title`, `DELETE /session/:sessionId` and `GET /events`, each over the mirror; `/info` advertises today's seven capabilities; approval answers and the stale-approval refusal are tested (`test/channel.integration.test.ts`). Where it differs from the decision and from today's `http()`:

- `/info` has no `model` or `subagents` per agent: eve's `describe()` carries neither, and only `GET /eve/v1/info`, an inspection route behind `allowAgentInfo`, has them. The hrefs are the channel's root paths; eve forwards no mount.
- Archive runs `mirror.archive`, then `cancel({ auth })`, under the per-session lock, and a send reads the archive mark under the same lock, so no turn starts once an archive answers (`409 zukhruf/session-archived`). The mark is read with `mirror.read`, the whole session read, on every send, because `mirror.session` does not carry it. A message sent behind the running turn before the archive still runs once the cancel ends that turn (probed: the turn ended `cancelled`, then eve admitted the held message and completed its turn in the archived session), where the old engine drops it; closing this needs a ruling.
- Delete runs `mirror.delete` under the lock, then `end({ auth })`, which stops a running turn, as this ADR orders it. A delete cut short between the two answers 404 on its retry and leaves the eve session to its timeout. A new conversation whose registration the mirror refuses (a deleted chat id) ends the session eve made for it.
- `/events` reads `mirror.subscribe`, filtered to the caller. The feed has no `reset`, so `ready` comes once. The feed subscribes on its first read, which starts as `ready` is written, so a change committed in those milliseconds can be missed.
- An answer on an assistant message whose id is not the turn eve's stream holds current is `409 zukhruf/session-turn-stale` (`StaleTurnError`) and runs nothing: eve would take a stale structured answer as a new user message and run a turn for it (`concepts/sessions-runs-and-streaming`, controls and rewind). The answer joins the paused turn, so its 202 names the asking turn.
- `POST …/turn/:turnId/cancel` finds a turn the mirror has not recorded yet on eve's stream, so a cancel right after the 202 that named the turn reaches it; one full-suite run answered 404 there before this.

Update 2026-12-17 (#8799 step 4b-c3): the gaps the 4b-c and 4b-d updates listed are closed to today's contract, each with a black-box test that failed first (`test/channel.integration.test.ts`):

- A retried submit with the same message id answers `202` with the same turn, after the turn and while it runs, and sends nothing; the id with other content is `409 zukhruf/session-message-id-reused` (`MessageIdReusedError`), also when both arrive at once. The channel keeps the map in the mirror (ADR 0006, update 4b-c3) under the session's lock; the digest is a copy of the old engine's, with a ledger.
- A message sent while a turn runs waits in the channel, not in eve. eve holds such a message unadmitted until the turn ends, then runs it, and nothing withdraws it: probed, the archive's cancel ended `turn_0`, then eve admitted the held message and `turn_1` completed; eve's docs say `cancel()` does not withdraw a queued message; a hook's `ctx.cancel()` on `delivery.admitted` still consumed it into a cancelled turn, which the read and the model's later history would show. So the lock is released while a turn runs at the tail of eve's stream, the POST follows the stream until that turn pauses or settles, and then sends under the lock, reading the archive mark first: a message queued behind a turn the archive interrupts answers `409 zukhruf/session-archived` and is never stored or read by the model. The `202` comes when the running turn ends, as before; a message no longer steers a running turn.
- `DELETE` ends eve's session first (an already ended one's `SessionNotActiveError` is ignored), then deletes our copy, both under the session's lock, so a DELETE cut short between them finishes on its retry. This reverses the Decision's order ("Delete writes the tombstone, purges our copy and calls `end()`").
- `/info` carries each agent's `model` (`{ provider, modelId }`: eve's external id `<provider>/<modelId>` split, a gateway model as `gateway`, none for a dynamic model) and `subagents` from `GET /eve/v1/info`, read with the new `client` option: the mirror principal's operator client, which the host's eve channel grants `allowAgentInfo`.
- `/events` writes `ready` once `mirror.subscribe` listens.
- A chat another agent registered on a shared mirror schema is a 404 on every session route, and `GET /history` leaves it out, as the old engine answers another runtime's chat. `/events` still carries such a chat's rows to its owner: the feed row names no agent.

Update 2026-12-17 (#8799 step 6): with `deepagentsChannel({ uploads })` the channel serves today's upload routes, `POST /session/:sessionId/uploads` and `GET`/`HEAD …/uploads/:fileId`, with today's receipt, byte ranges, refusals and `/info` capability (`test/uploads.integration.test.ts`, the old `uploads-http` cases on a real eve app with Docker sandboxes). Where it differs from today's `uploadsHttp`:

- An eve sandbox is named by the eve session's id (ADR 0005), and the composer uploads before the first message, so an upload to a new conversation starts its session as a first message does: `create`, then `mirror.register`. The conversation is then in `GET /history` before any message, and `GET /session/:sessionId` reads it; the old engine kept no chat for an upload alone.
- Another user's chat id answers `404 zukhruf/session-not-found` on `GET …/uploads/:fileId` too, also before any turn, where the old engine answered `zukhruf/upload-not-found` from the caller's own empty sandbox. The upload that names such a chat id gets a short-lived sandbox of its own: eve starts one for the session it makes at the caller's address, and deletes it once the refused registration ends that session (probed: two containers, then one).
- The reminder of a message's attached files is eve's `context` on the send: a user message just before the message, kept in eve's history and out of the mirror's read, where the old engine appended it to the message as a reminder part. It names eve's `read_file` tool. A regenerate re-sends the turn's message without it.
- An upload or a read starts a stopped sandbox, and nothing stops it until eve's idle stop after the session's next turn; the old engine armed its idle stop after each borrow.
- `publish_upload`, the old plugin's tool that adopts a file the agent wrote, has no eve counterpart yet.

Update 2026-12-17 (owner ruling, #8799): `publish_upload` is dropped on eve. `@deepagents/eve/uploads` has no counterpart, and the tool is deleted with the old plugin at step 10. When a consumer names the need, it comes back as `Uploads.publish` plus an exported eve tool.

Update 2026-12-17 (#8941, #8940, bcc59895): two lines of the step 6 update no longer hold. An upload or a file read never starts the session's sandbox: the routes go through `@deepagents/sandbox`'s `SandboxFilesEnvironment.files`, which reads and writes a created or stopped container without starting it, so a stopped sandbox stays stopped. A regenerate keeps the uploads reminder: eve stores the reminder as its own history message before the person's message, and regenerate drops only from that message on (a test pins it).

Update 2026-12-17 (owner ruling): the old engine is not deleted, so `plugins/http/**` stays beside this channel, and `publish_upload` stays with the old engine's uploads plugin.

Update 2026-12-25 (#8946): a message is in our outbox before eve gets it (ADR 0006, same update). Where it differs from the updates above:

- A process that died after eve took the message and before the channel recorded it left a retry that eve ignored, so the person read `409 zukhruf/session-delivery-started-no-turn` for a message that ran. The retry now answers `202` with that turn, and runs nothing again.
- Every request that sends (a message, an answer, a regenerate) first finishes the open send, under the session's lock and the same idempotency key. An open row means the send was not acknowledged: the process died, or a call failed. eve names no first delivery for a repeated key, so the channel reads the stream from the line the message was admitted at and takes the consumed delivery with the message's text. A delivery of this channel that settles there without a turn ends the wait as a first send does (`DeliveryStartedNoTurnError`), unless its `reason` is `duplicate idempotency key`; a cancel is a delivery too and does not (probed: it settles `ignored` with no turn).
- When the person writes something else instead of retrying, the open message goes first and the new one after its turn: eve may have accepted it, so it is never dropped.
- An answer goes to eve only while eve still waits for every approval it answers, each asked by the turn the assistant message names; else it is the 409 it already had (`StaleTurnError`), and nothing is sent. The channel reads that from eve's stream (an `interaction.opened` with no `interaction.settled` yet), after it finished an open send. This replaces the comparison of turn ids above, which misses a stale answer: a message that joins a paused turn, an open one or one from another tab, makes eve withdraw the turn's open approvals (probed: `interaction.settled` is `withdrawn`, `superseded-by-message`) while the turn keeps its id, and eve would give the answer to the model as a new message. An open message whose own turn asked for the approval withdraws nothing, since eve ignores the repeat, so the answer is accepted.
- A regenerate that found an open send is refused after it, and sends nothing: `RegenerateRefusedError` (`in-progress`), a 409. It reads the latest turn from the mirror, whose leader may not have recorded the open message's turn yet.
- A message id eve takes for no idempotency key (empty, or over 256 characters) is a `400 api/validation-failed`, where it was a 500: an admitted message eve always refuses would hold up its session for good.

Update 2026-12-25 (#8989): a first message or a first upload to a deleted chat id answers its 404 before eve makes a session (`mirror.refuseDeleted`); before, eve made one and the refused registration ended it. When the mirror refuses the registration, the session at the caller's address is ended whether or not this request created it: a request whose process died before it registered left one there, and the next request finds it, unless the chat id was deleted meanwhile. ADR 0010's update of the same day names the window in which a deleted chat's session still stays open. A registration that fails for another reason, such as a lost connection, no longer ends the session: the next request registers it.

## Context

Every client of ours speaks `@deepagents/agent/http`: the paths of `plugins/http/session-routes.ts` and `turn-routes.ts` (`/session/:sessionId`, `…/stream`, `…/cancel`, `…/turn/:turnId`, `…/turn/:turnId/cancel`, `…/archive`, `…/unarchive`, `…/title`, `/history`, `/events`), JSON bodies, and AI SDK `UIMessageChunk` SSE. react-genai's transport, devtool and Meddit depend on it.

eve's own routes (`/eve/v1/session*`) speak NDJSON `EveMessage`, and its frontend hooks are `useEveAgent`. Its AI SDK UI bridge (`hosts/runtime/ui-message-stream.js`) is not exported (the `eve/ai` export holds only `decide`) and refuses `regenerate-message`; the docs say to adapt `EveMessage` yourself (`use-eve-agent/index.mdx:70`).

A custom channel (`defineChannel` from `eve/channels`) has routes whose handlers get `from(address)`: the session that currently owns a channel-local address, with `create` (a session with no turn, optionally seeded with `history`), `send`, `respond`, `cancel({ turnId })`, `compact`, `clear` and `end` (`channel/channel-operations.d.ts`, `channel/routes.d.ts`). Route auth is `AuthFn`, which returns a `SessionAuthContext` with a `principalId` (`eve/channels/auth`). `eve/server`'s `sessions` APIs run without channel auth (probe-owner, `server/index.d.ts`).

## Decision

- `deepagentsChannel({ mirror, marks, auth })` serves today's paths, JSON and UI-message SSE. The same HTTP contract suite runs against the old `http()` and this channel.
- The channel's address is the conversation, `{ userId: auth.principalId, chatId: sessionId }`, so one user's chat id never reaches another user's session, and eve keeps the address-to-session map.
- Turn routes: a new conversation is `from(address).create({ auth })`, then `mirror.register`, then `send`, as ADR 0006 requires; a later message is `send`; an approval or a client tool answer is `respond`; cancel is `cancel({ turnId })`; regenerate is `marks.mark(...)` then a re-send of the last user text (ADR 0007).
- The stream route translates eve's events into `UIMessageChunk` with our own translator. Its fidelity (tool parts, approvals, `data-*` parts, elements) is Open R1, and the plan's first deciding risk.
- Session routes (`/history`, read, rename, archive, unarchive, delete, `/events`) run over the mirror's registry and feed. Delete writes the tombstone, purges our copy and calls `end()`.
- Every call that reaches eve comes after our owner check against the registry.
- The session wire contract (request and response schemas, the error-to-status map) is imported from `@deepagents/sessions` after plan step 4a moves it there, so this channel never imports the old engine.

## Enforcement

Step 4b: the HTTP contract suite against both hosts; react-genai's transport renders streaming and static answers from the eve host, bold and links included (the consumer render-probe rule, #5911); an owner-check test per route that reaches eve.

## Alternatives

- eve's `/eve/v1` routes and `useEveAgent` in our UI: the wire format changes for every consumer and the message format becomes `EveMessage`. Rejected in the plan.
- Import eve's internal `ui-message-stream.js`: not exported, refuses regenerate, and would break on any eve release.
- `to(channel).send` with session ids we keep (the plan's wording): the channel would hold its own address map, which `from(address)` already is.

## Consequences

- `plugins/http/**` is deleted with the old engine; its contract tests are the parity suite until then.
- The delete saga exists twice while migrating: strike 2, with a ledger and a backlog item `--until "a third consumer"` (ADR 0001).
