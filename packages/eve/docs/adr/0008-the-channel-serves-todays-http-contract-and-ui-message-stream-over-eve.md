# The channel serves today's HTTP contract and UI-message stream over eve

Status: accepted by Ezz on 2026-12-16 (#8794 step 0 paper review: all ten ADRs approved).

Update 2026-12-16 (#8799): R1 is probed and ruled ([probe](../../../../docs/research/eve-migration-2026-12/probe-r1-ui-stream.md)). The translator carries text, reasoning, tool parts, approvals and `data-*` parts; the stream drops provider `source-*` parts, UI `providerMetadata` and the output token split, for which eve has no event. The decision below stands.

Update 2026-12-17 (#8799 step 4b-a): the delete saga's strike-2 item is #8856, waiting for step 10 (the old engine's deletion), not for a third consumer.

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
