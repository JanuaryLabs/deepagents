# @deepagents/sessions

> **Design ruled on 2026-12-16 (#8732).** The code lives in this package (moved 2026-12-16, step 3 of #8732).

What a session is, on any engine: the conversation tree and its paths, turn ids, the session errors, the tombstones of deleted chats, the session read, preview and title, the status events a session list watches, and the wire contract of the session routes. The engine (`@deepagents/agent` today, eve later) runs the turns and produces the events; this package says what they are.

## Scope

| Now (first release)                                                                             | Later                                                                                                                                 | Never                                                                                    |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| The conversation tree: `ConversationId`, `AgentThread`, `AgentPath`, `AgentDirectory`           | (the session routes over eve's mirror are built in `@deepagents/eve/channel`, #8799 step 4b-d; they use this package's wire contract) | Running a turn, the queue, streams, admission: the engine owns them                      |
| Turn ids: `AgentTurnId`, `agentTurnIdSchema`, `conversationNamespace`                           |                                                                                                                                       | A `SessionOperations` port with one implementer (ADR 0005)                               |
| The session errors and `assertConversationOwner`                                                | A boss-free storage composition, when a second engine needs one (ADR 0005)                                                            | The delete and archive sagas: they stop live work, so they stay in the engine (ADR 0005) |
| Tombstones: `DeletedConversationStore`, over a Postgres or SQLite database                      |                                                                                                                                       | Any import of `@deepagents/agent` or of context's stream symbols (ADRs 0001, 0003)       |
| The session read (`projectSession`), preview, title, model-only content kinds, attached uploads |                                                                                                                                       |                                                                                          |
| The status event contract, the status decision, child activity, the approval predicates         |                                                                                                                                       |                                                                                          |
| The session wire contract: request schemas, the error responses, the `/events` and 202 shapes   |                                                                                                                                       | The route handlers: each engine mounts its own (Hono in `@deepagents/agent/http`)        |

## Read a session

```ts
import { type SessionSource, projectSession } from '@deepagents/sessions';

// The engine builds the source from its chain, its streams and its queue.
const { messages, turns } = projectSession(conversation, source);
```

`projectSession` is a pure function. The engine reads the chain, maps each stream's status to a `SessionTurnStatus` and names the queue's current turn; this package groups the chain into Codex turns and drops the model-only messages.

## Find a thread in a conversation tree

```ts
import { AgentDirectory } from '@deepagents/sessions';

const directory = new AgentDirectory(store); // a @deepagents/context ContextStore
const root = await directory.loadOrCreateRoot(conversation, 'assistant');
const child = await directory.find(root, 'researcher');
```

## Refuse a deleted chat

```ts
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';

import { DeletedConversationStore } from '@deepagents/sessions';

const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
  schema: 'public',
});
const tombstones = new DeletedConversationStore(database);
await tombstones.add(chatId, Date.now());
await tombstones.has(chatId); // true, for every user
```

The host builds the database, a `PostgresDatabase` or a `SqliteDatabase` of `@zukhruf/database`, and closes its connection. The store makes its table before its first statement and keeps its rows; over a database with `migrate: false` it only checks it (`SchemaDriftError`). `provision()` does it earlier, for a deploy step or before a transaction: `tombstones.bind(transaction)`, on Postgres alone, gives the same store, on the table of its own schema, inside a `database.transaction`, and makes no table. Every verb takes `{ signal }` last.

## Watch a session list

```ts
import type { ConversationStatusEvent } from '@deepagents/sessions';

const events: AsyncIterable<ConversationStatusEvent> =
  await runtime.subscribeConversationStatus(signal);
for await (const event of events) {
  if (event.type === 'change') render(event.conversation, event.status);
}
```

A `ConversationStatusEvent` is a `change`, `deleted`, `archived`, `unarchived`, `titled` or `reset`. The event types live here; the producer is the engine's (`AgentRuntime.subscribeConversationStatus` over `ConversationStatusProjector` in `@deepagents/agent` today, the cursor mirror on eve).

## Answer a session route

```ts
import {
  sessionErrorResponse,
  sessionIdSchema,
  turnBodySchema,
} from '@deepagents/sessions';

const body = turnBodySchema.parse(await request.json());
// …run the turn; on a throw:
const answer = sessionErrorResponse(error, sessionId);
if (answer) return Response.json(answer.body, { status: answer.status });
throw error;
```

The schemas validate what a client sends (`sessionIdSchema`, `turnBodySchema`, `titleBodySchema`, `historyArchivedSchema`); `sessionErrorResponse` turns a session error into its status and body and returns `undefined` for any other error, so the engine maps its own errors after it. `AgentHistoryItem` is the item of `GET /history` and of the `…/unarchive` response. `OwnerEvent` and `ConversationOwnerEvent` are what `GET /events` sends, and `ZUKHRUF_SESSION_ID_HEADER` and `ZUKHRUF_TURN_ID_HEADER` name the headers of the 202 that accepts a turn. The functions are framework-free: `@deepagents/agent/http` mounts them on Hono, and an eve channel can mount the same contract.

## Imports

One import, `@deepagents/sessions`. No subpath: the host builds the database of the tombstones and installs its driver, and `node:sqlite` is built in.

| Group               | Exports                                                                                                                                                                                                                                            | Public in `@deepagents/agent` before the move                                       |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Conversation tree   | `ConversationId`, `AgentThread`, `AgentThreadOptions`, `AgentPath`, `AgentDirectory`                                                                                                                                                               | all but `AgentDirectory`                                                            |
| Turn ids            | `AgentTurnId`, `agentTurnIdSchema`, `conversationNamespace`                                                                                                                                                                                        | none                                                                                |
| Errors              | `ConversationNotFoundError`, `assertConversationOwner`, `ConversationArchivedError`, `ConversationNotArchivedError`, `EmptySessionTitleError`, `TurnNotFoundError`                                                                                 | all but `assertConversationOwner`                                                   |
| Tombstones          | `DeletedConversationStore`, `DeletedConversations`                                                                                                                                                                                                 | `DeletedConversationStore`, `DeletedConversations`                                  |
| Session read        | `SessionRead`, `SessionTurn`, `SessionTurnStatus`, `SessionSource`, `projectSession`                                                                                                                                                               | the first three, as types                                                           |
| Preview and title   | `sessionPreview`, `sessionText`, `SessionTitles`, `SessionTitleRequest`, `SessionTitleWarning`                                                                                                                                                     | none                                                                                |
| Message kinds       | `ModelOnlyContentKind`, `contentKindMetadata`, `isModelOnlyMessage`, `AttachedUpload`, `attachedUploads`                                                                                                                                           | none                                                                                |
| Status contract     | `ConversationActiveFlag`, `ConversationStatus`, `ConversationStatusChange`, `ConversationDeleted`, `ConversationArchived`, `ConversationUnarchived`, `ConversationTitled`, `ConversationStatusEvent`                                               | all, as types                                                                       |
| Status decision     | `ConversationStatusFacts`, `decideConversationStatus`                                                                                                                                                                                              | none                                                                                |
| Child activity      | `ChildActivity`, `ChildProgress`, `childActivitySchema`, `childActivitiesSchema`, `childActivityMetadataSchema`, `withChildActivity`                                                                                                               | `ChildActivity`, `ChildProgress`, as types                                          |
| Approval predicates | `hasUnansweredApprovals`, `hasPendingClientInput`, `isPausedHead`                                                                                                                                                                                  | none                                                                                |
| Wire contract       | `sessionIdSchema`, `titleBodySchema`, `historyArchivedSchema`, `turnBodySchema`, `sessionErrorResponse`, `SessionErrorResponse`, `OwnerEvent`, `ConversationOwnerEvent`, `ZUKHRUF_SESSION_ID_HEADER`, `ZUKHRUF_TURN_ID_HEADER`, `AgentHistoryItem` | the four of `@deepagents/agent/http`, and `AgentHistoryItem` of `@deepagents/agent` |

49 exports. Every name is today's name (ADR 0002) but the two of the status decision, which the prepare step took out of `conversationStatusOf` (see Open). 24 were public in `@deepagents/agent` before the move; the other 25 are modules the engine imported by relative path and now imports across a package boundary (ADR 0006).

The wire contract added 10 exports (step 4a of #8799), and `AgentHistoryItem` an 11th (step 4b-a2, out of the engine's `runtime/agent-runtime.ts`; the API report lists 61 declarations, with `SessionTitleWarning` of #5737),, out of `packages/agent/src/plugins/http`. Four were public in `@deepagents/agent/http`, which keeps no re-export (ADR 0002). Of the other six, `sessionIdSchema` and the three body schemas were private to the plugin, `historyArchivedSchema` is the inline `archived` query of `GET /history` given a name, and `sessionErrorResponse` with its `SessionErrorResponse` is the part of `http()`'s error handler that maps this package's errors.

`SessionSource` was a private interface of `session-read.ts` until the move exported it. It took its shape in the prepare step (cut 7 of ADR 0001): `streams` maps a turn id to `{ status: SessionTurnStatus; error?: string }` instead of context's `StreamData`, and `current` is `{ streamId; question? }` instead of the engine's `TurnRef`. The engine's `turnStatusOf` map is in `runtime/turn-status.ts`. No public name changes.

## Where each export comes from

The prepare step (step 2 of #8732) gathered every module in one folder, `packages/agent/src/sessions`, that imported nothing outside it but the packages under Dependencies; the move (step 3) took that folder whole to `packages/sessions/src`.

| Export                                                                                           | File under `packages/sessions/src`                                                                                                   |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `AgentThread`, `AgentThreadOptions`                                                              | `agent-thread.ts`                                                                                                                    |
| `AgentPath`                                                                                      | `agent-path.ts`                                                                                                                      |
| `AgentDirectory`                                                                                 | `agent-directory.ts`                                                                                                                 |
| `AgentTurnId`, `agentTurnIdSchema`, `conversationNamespace`                                      | `agent-turn-id.ts`                                                                                                                   |
| `ConversationNotFoundError`, `assertConversationOwner`                                           | `conversation-not-found-error.ts`                                                                                                    |
| `ConversationArchivedError`, `ConversationNotArchivedError`                                      | `conversation-archived-error.ts`                                                                                                     |
| `EmptySessionTitleError`                                                                         | `empty-session-title-error.ts`                                                                                                       |
| `TurnNotFoundError`                                                                              | `turn-not-found-error.ts`                                                                                                            |
| the tombstone store (its drivers and their DDL stay internal)                                    | `deleted-conversations/**`                                                                                                           |
| `SessionRead`, `SessionTurn`, `SessionTurnStatus`, `projectSession`                              | `session-read.ts`                                                                                                                    |
| `sessionPreview`, `sessionText`                                                                  | `session-preview.ts`                                                                                                                 |
| `SessionTitles`, `SessionTitleRequest`, `SessionTitleWarning`                                    | `session-title.ts`                                                                                                                   |
| `ModelOnlyContentKind`, `contentKindMetadata`, `isModelOnlyMessage`                              | `content-kind.ts`                                                                                                                    |
| `AttachedUpload`, `attachedUploads`                                                              | `attached-uploads.ts`                                                                                                                |
| `ChildActivity`, `ChildProgress` and the three schemas                                           | `conversation-status/child-progress.ts`                                                                                              |
| the status types and `withChildActivity`                                                         | `conversation-status/status.ts`, cut out of the engine's `runtime/conversation-status/projector.ts`                                  |
| `ConversationStatusFacts`, `decideConversationStatus`                                            | `conversation-status/status-decision.ts`, the decision taken out of the engine's `conversationStatusOf` (see Open)                   |
| the approval predicates                                                                          | `approval-predicates.ts`, cut out of `runtime/approval-controller.ts`; `ApprovalController` stays                                    |
| `ConversationId`                                                                                 | `conversation-id.ts`, cut out of `mailbox/types.ts`; the communication types go to `@deepagents/team`                                |
| the request schemas, `OwnerEvent`, `ConversationOwnerEvent`, the 202 headers, `AgentHistoryItem` | `session-route-schemas.ts`, out of the engine's `plugins/http/{shared,session-routes,turn-routes}.ts` and `runtime/agent-runtime.ts` |
| `sessionErrorResponse`, `SessionErrorResponse`                                                   | `session-error-response.ts`, out of `http()`'s error handler in `plugins/http/index.ts`                                              |

What stays in the engine: `ConversationStatusProjector` and its options, `conversationStatusOf`, `ConversationStatusChangeSource`, `ConversationStatusChangeHint`, `PgBossConversationStatusChangeSource`, `ApprovalController`, `isUserQuestion`, and every integration test that drives `AgentRuntime`. The tests that moved with the code are `test/agent-path.integration.test.ts` and `test/agent-thread.integration.test.ts`; they import only `AgentPath` and `AgentThread`.

## Errors

| Error                          | When                                                     | What the caller does                   |
| ------------------------------ | -------------------------------------------------------- | -------------------------------------- |
| `ConversationNotFoundError`    | no session with this id for this user, or it was deleted | show not found; the id is not reusable |
| `ConversationArchivedError`    | a write to an archived session                           | unarchive it first                     |
| `ConversationNotArchivedError` | unarchive of a session that is not archived              | nothing to do                          |
| `EmptySessionTitleError`       | a rename to a blank title                                | ask for a title                        |
| `TurnNotFoundError`            | a turn id of another conversation, or no such turn       | show not found                         |

Each class is branded with the package's `ErrorScope` (`@zukhruf/errors`), so `instanceof` also recognizes an error of another copy of this package from this release on, and refuses a foreign error that only has the same `name`.

The engine throws these today (`agent-runtime.ts`, `agent-control-plane.ts`, `agent-residency.ts`) and keeps throwing them; it imports the classes from here. `sessionErrorResponse` maps them to status codes: 404 for `ConversationNotFoundError` and `TurnNotFoundError`, 409 for the two archive errors, 400 for `EmptySessionTitleError`. `http()` calls it first and maps the engine's own errors (`MessageIdReusedError`, `StaleTurnError`, `AgentThreadLimitError`) after it.

## Warnings

| Warning               | Code                                      | When                                                                                    |
| --------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------- |
| `SessionTitleWarning` | `DEEPAGENTS_ZUKHRUF_SESSION_TITLE_FAILED` | a title call failed, answered an empty title, or its title was not written to the store |

`SessionTitles` emits it with `process.emitWarning` and never throws it: the session stays untitled until its next turn. `detail` names the chat and `cause` is the failure. A `process.on('warning', …)` listener tests `warning instanceof SessionTitleWarning`; a host that can hold two copies of this package compares `code`.

## Dependencies

```
@deepagents/agent (engine) ──> @deepagents/team ──> @deepagents/sessions ──> @deepagents/context
          └───────────────────────────────────────────────┘
```

- Runtime: `@deepagents/context`, `@deepagents/elements` (the `elements` of `turnBodySchema`), `ai`, `zod`, `uuid`, `@zukhruf/async` (`WaitGroup` in `SessionTitles`), `@zukhruf/database` (types: the database that the host builds for the tombstones), `@zukhruf/errors` (`ErrorScope`, the brand of the session errors), `@zukhruf/sql` (`quoteIdentifier` in the Postgres driver of the tombstones), `@ai-sdk/provider-utils` (a type).
- The direction rule: the engine imports this package; this package never imports `@deepagents/agent`, `@deepagents/team`, `@deepagents/providers`, or context's stream symbols (ADRs 0001, 0003).

## Decisions

| ADR                                                                                                        | Decision                                                                        | Spans          |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------- |
| [0001](./docs/adr/0001-the-engine-stays-in-deepagents-agent-and-three-gap-packages-depend-away-from-it.md) | the engine/gap cut, the dependency direction and the 8 cuts                     | all three      |
| [0002](./docs/adr/0002-the-move-renames-no-export-and-keeps-no-re-export-in-deepagents-agent.md)           | the move renames no export, changes no behavior and keeps no re-export          | all three      |
| [0003](./docs/adr/0003-context-keeps-its-stream-module-and-a-lint-rule-bans-gap-packages-from-it.md)       | context's `lib/stream` stays, and gap packages are lint-banned from its symbols | all three      |
| [0004](./docs/adr/0004-sessions-owns-the-conversation-tree-the-session-read-and-the-status-contract.md)    | what this package owns, and that the engine keeps every producer                | sessions       |
| [0005](./docs/adr/0005-no-session-operations-port-and-no-boss-free-storage-before-a-second-engine.md)      | no `SessionOperations` port and no boss-free storage now                        | sessions       |
| [0006](./docs/adr/0006-modules-the-engine-imported-by-path-become-root-exports.md)                         | the 26 modules the engine imported by relative path become root exports         | sessions, team |

ADRs 0001 to 0003 hold for `@deepagents/team` and `@deepagents/providers` too; their READMEs link here.

## Open

| Question                                                                                                                                                                                                                                                                                                                 | The probe that settles it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | What each result decides                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Settled in step 2 of #8732 (the prepare commit): this package owns the pure status decision, `decideConversationStatus(facts) → ConversationStatus` in `conversation-status/status-decision.ts`, and the engine's `conversationStatusOf` (`runtime/conversation-status/projector.ts`) only reads the facts and calls it. | The facts are `{ activity: 'running' }` or `{ activity: 'idle' \| 'queued'; head; lastTurn }`, with `lastTurn` a `SessionTurnStatus` the engine maps with `turnStatusOf`; no engine type is in the signature. `nx run @deepagents/agent:typecheck` and the conversation-status tests passed with `conversationStatusOf` calling it. Not probed: the eve mirror (`~/.claude/scratch/eve-backbone-probe-mirror.md`) records `turn.started`/`turn.settled` (running, idle) and the events that make the head, but its probe shows no queued state and no failed outcome of a turn. | Both engines call the decision. If eve's mirror cannot supply `queued` or a failed last turn, its producer maps what it has to these facts; the decision stays here. |

## The same concepts in other systems

| Here                                          | Codex (parity target)                                      | eve 1.16.0 (#7360 probe)                             |
| --------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------- |
| `SessionRead`, `projectSession`               | `thread/read`, `Turn`, `TurnStatus`                        | no session read; the gap layer keeps its own history |
| `ConversationStatus`                          | `ThreadStatus` (`thread/status/changed`)                   | the cursor mirror produces it                        |
| `ConversationDeleted`, `…Archived`, `…Titled` | `thread/deleted`, `thread/archived`, `thread/name/updated` | no session list or delete: our copy plus eve `end`   |
| `AgentThread`, `AgentPath`                    | the thread tree of the multi-agent tools                   | session membership is native                         |

Codex names come from the doc comments of our port (`projector.ts:35-82`, `session-read.ts:12-30`); the Codex source was not reopened for this paper.

## Who uses what

| User                                                                                        | Uses                                                                                             |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `@deepagents/agent` (engine)                                                                | every export; 87 import edges after the move (plan, `packages3.mjs`)                             |
| `@deepagents/team`                                                                          | `ConversationId`, `AgentThread`, `AgentPath`; 5 import edges                                     |
| Meddit (`apps/backend/src/routes/answer-rating.route.ts`, `tools/live-check/agent-host.ts`) | `TurnNotFoundError` and the `AgentHistoryItem` type, since its move to 7.114.12 (meddit 97e59ad) |
| demos, `apps/docs`, `packages/devtool`                                                      | the moved names, from this package since the move commit                                         |

## What changes for a caller

Before:

```ts
import {
  AgentThread,
  ConversationNotFoundError,
  type ConversationStatusEvent,
  TurnNotFoundError,
} from '@deepagents/agent';
```

After:

```ts
import {
  AgentThread,
  ConversationNotFoundError,
  type ConversationStatusEvent,
  TurnNotFoundError,
} from '@deepagents/sessions';
```

`@deepagents/agent` keeps no re-export (ADR 0002).
