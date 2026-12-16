# @deepagents/sessions

> **Design for review (#8732, 2026-12-16).** This folder holds the API on paper and nothing else. The code still lives in `@deepagents/agent` (`packages/agent/src`). It moves only after the review (step 3 of #8732).

What a session is, on any engine: the conversation tree and its paths, turn ids, the session errors, the tombstones of deleted chats, the session read, preview and title, and the status events a session list watches. The engine (`@deepagents/agent` today, eve later) runs the turns and produces the events; this package says what they are.

## Scope

| Now (first release)                                                                             | Later                                                                                    | Never                                                                                    |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| The conversation tree: `ConversationId`, `AgentThread`, `AgentPath`, `AgentDirectory`           | The session routes over eve's cursor mirror, when the eve host exists (#7360)            | Running a turn, the queue, streams, admission: the engine owns them                      |
| Turn ids: `AgentTurnId`, `agentTurnIdSchema`, `conversationNamespace`                           | A pure status decision out of the engine's projector, if the open question below says so | A `SessionOperations` port with one implementer (ADR 0005)                               |
| The session errors and `assertConversationOwner`                                                | A boss-free storage composition, when a second engine needs one (ADR 0005)               | The delete and archive sagas: they stop live work, so they stay in the engine (ADR 0005) |
| Tombstones: `DeletedConversationStore` and its Postgres and SQLite stores                       |                                                                                          | Any import of `@deepagents/agent` or of context's stream symbols (ADRs 0001, 0003)       |
| The session read (`projectSession`), preview, title, model-only content kinds, attached uploads |                                                                                          |                                                                                          |
| The status event contract, child activity, the approval predicates                              |                                                                                          |                                                                                          |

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

## Imports

One import, `@deepagents/sessions`. No subpath: `pg` is a type-only import of the Postgres tombstone store, and `node:sqlite` is built in.

| Group               | Exports                                                                                                                                                                                              | Public in `@deepagents/agent` today                |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Conversation tree   | `ConversationId`, `AgentThread`, `AgentThreadOptions`, `AgentPath`, `AgentDirectory`                                                                                                                 | all but `AgentDirectory`                           |
| Turn ids            | `AgentTurnId`, `agentTurnIdSchema`, `conversationNamespace`                                                                                                                                          | none                                               |
| Errors              | `ConversationNotFoundError`, `assertConversationOwner`, `ConversationArchivedError`, `ConversationNotArchivedError`, `EmptySessionTitleError`, `TurnNotFoundError`                                   | all but `assertConversationOwner`                  |
| Tombstones          | `DeletedConversationStore`, `DeletedConversations`, `PostgresDeletedConversationStore`, `PostgresDeletedConversationStoreOptions`, `SqliteDeletedConversationStore`                                  | `DeletedConversationStore`, `DeletedConversations` |
| Session read        | `SessionRead`, `SessionTurn`, `SessionTurnStatus`, `SessionSource`, `projectSession`                                                                                                                 | the first three, as types                          |
| Preview and title   | `sessionPreview`, `sessionText`, `SessionTitles`, `SessionTitleRequest`                                                                                                                              | none                                               |
| Message kinds       | `ModelOnlyContentKind`, `contentKindMetadata`, `isModelOnlyMessage`, `AttachedUpload`, `attachedUploads`                                                                                             | none                                               |
| Status contract     | `ConversationActiveFlag`, `ConversationStatus`, `ConversationStatusChange`, `ConversationDeleted`, `ConversationArchived`, `ConversationUnarchived`, `ConversationTitled`, `ConversationStatusEvent` | all, as types                                      |
| Child activity      | `ChildActivity`, `ChildProgress`, `childActivitySchema`, `childActivitiesSchema`, `childActivityMetadataSchema`, `withChildActivity`                                                                 | `ChildActivity`, `ChildProgress`, as types         |
| Approval predicates | `hasUnansweredApprovals`, `hasPendingClientInput`, `isPausedHead`                                                                                                                                    | none                                               |

50 exports. Every name is today's name (ADR 0002). 24 are public in `@deepagents/agent` today; the other 26 are modules the engine imported by relative path and now imports across a package boundary (ADR 0006).

`SessionSource` is today a private interface of `session-read.ts`. It changes shape in the prepare step (cut 7 of ADR 0001): `streams` maps a turn id to `{ status: SessionTurnStatus; error?: string }` instead of context's `StreamData`, and `current` is `{ streamId; question? }` instead of the engine's `TurnRef`. The engine's `turnStatusOf` map (`session-read.ts:43`) moves to the engine. No public name changes.

## Where each export comes from

| Export                                                              | Today's file under `packages/agent/src`                                                 |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `AgentThread`, `AgentThreadOptions`                                 | `control-plane/agent-thread.ts`                                                         |
| `AgentPath`                                                         | `control-plane/agent-path.ts`                                                           |
| `AgentDirectory`                                                    | `control-plane/agent-directory.ts`                                                      |
| `AgentTurnId`, `agentTurnIdSchema`, `conversationNamespace`         | `control-plane/agent-turn-id.ts`                                                        |
| `ConversationNotFoundError`, `assertConversationOwner`              | `control-plane/conversation-not-found-error.ts`                                         |
| `ConversationArchivedError`, `ConversationNotArchivedError`         | `control-plane/conversation-archived-error.ts`                                          |
| `EmptySessionTitleError`                                            | `control-plane/empty-session-title-error.ts`                                            |
| `TurnNotFoundError`                                                 | `control-plane/turn-not-found-error.ts`                                                 |
| the tombstone stores (and their DDL, which stays internal)          | `deleted-conversations/**`                                                              |
| `SessionRead`, `SessionTurn`, `SessionTurnStatus`, `projectSession` | `runtime/session-read.ts`                                                               |
| `sessionPreview`, `sessionText`                                     | `runtime/session-preview.ts`                                                            |
| `SessionTitles`, `SessionTitleRequest`                              | `runtime/session-title.ts`                                                              |
| `ModelOnlyContentKind`, `contentKindMetadata`, `isModelOnlyMessage` | `runtime/content-kind.ts`                                                               |
| `AttachedUpload`, `attachedUploads`                                 | `runtime/attached-uploads.ts`                                                           |
| `ChildActivity`, `ChildProgress` and the three schemas              | `runtime/conversation-status/child-progress.ts`                                         |
| the status types and `withChildActivity`                            | `runtime/conversation-status/projector.ts:35-84` and `:510`; the rest of the file stays |
| the approval predicates                                             | `runtime/approval-controller.ts:30-63`; `ApprovalController` stays                      |
| `ConversationId`                                                    | `mailbox/types.ts:4`; the communication types go to `@deepagents/team`                  |

What stays in the engine: `ConversationStatusProjector` and its options, `conversationStatusOf`, `ConversationStatusChangeSource`, `ConversationStatusChangeHint`, `PgBossConversationStatusChangeSource`, `ApprovalController`, `isUserQuestion`, and every integration test that drives `AgentRuntime`. The tests that move with the code are `agent-path.integration.test.ts` and `agent-thread.integration.test.ts`; they import only `AgentPath` and `AgentThread`.

## Errors

| Error                          | When                                                     | What the caller does                   |
| ------------------------------ | -------------------------------------------------------- | -------------------------------------- |
| `ConversationNotFoundError`    | no session with this id for this user, or it was deleted | show not found; the id is not reusable |
| `ConversationArchivedError`    | a write to an archived session                           | unarchive it first                     |
| `ConversationNotArchivedError` | unarchive of a session that is not archived              | nothing to do                          |
| `EmptySessionTitleError`       | a rename to a blank title                                | ask for a title                        |
| `TurnNotFoundError`            | a turn id of another conversation, or no such turn       | show not found                         |

The engine throws these today (`agent-runtime.ts`, `agent-control-plane.ts`, `agent-residency.ts`) and keeps throwing them; it imports the classes from here. The HTTP plugin's session routes map them to status codes.

## Dependencies

```
@deepagents/agent (engine) ──> @deepagents/team ──> @deepagents/sessions ──> @deepagents/context
          └───────────────────────────────────────────────┘
```

- Runtime: `@deepagents/context`, `ai`, `zod`, `uuid`, `@zukhruf/async` (`WaitGroup` in `SessionTitles`), `@zukhruf/schema-drift`, `@ai-sdk/provider-utils` (a type), `pg` as an optional peer (a type).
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

| Question                                                                                                                                                                                                                                                                                                       | The probe that settles it                                                                                                                                                                                                                                                                                                                                                                                | What each result decides                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Does this package own a pure status decision, `(facts) → ConversationStatus`, taken out of the engine's projector (`projector.ts:160-509`) and `conversationStatusOf` (`projector.ts:537-581`)? Today the decision (queue activity, head message, last stream status → status) and the reads are one function. | Read `projector.ts:160-581` and list each read and each branch. Write the pure function in a patch file over the facts `{ activity, head, lastStreamStatus }`, call it from `conversationStatusOf`, and run `nx run @deepagents/agent:typecheck` and the conversation-status tests. Then check whether eve's cursor mirror (`~/.claude/scratch/eve-backbone-probe-mirror.md`) can supply the same facts. | The mirror can supply them: the decision moves here, and both engines call it. It cannot: the decision stays in the engine, and eve's producer writes its own (strike 1). |
| `StaleTurnError` and `MessageIdReusedError` go to `@deepagents/team` in the plan, but only the engine's enqueue throws them (`agent-control-plane.ts:156`, `:223`) and only the turn routes map them. See the team README.                                                                                     | none: a placement ruling                                                                                                                                                                                                                                                                                                                                                                                 | team, as the plan says, or the engine                                                                                                                                     |

## The same concepts in other systems

| Here                                          | Codex (parity target)                                      | eve 1.16.0 (#7360 probe)                             |
| --------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------- |
| `SessionRead`, `projectSession`               | `thread/read`, `Turn`, `TurnStatus`                        | no session read; the gap layer keeps its own history |
| `ConversationStatus`                          | `ThreadStatus` (`thread/status/changed`)                   | the cursor mirror produces it                        |
| `ConversationDeleted`, `…Archived`, `…Titled` | `thread/deleted`, `thread/archived`, `thread/name/updated` | no session list or delete: our copy plus eve `end`   |
| `AgentThread`, `AgentPath`                    | the thread tree of the multi-agent tools                   | session membership is native                         |

Codex names come from the doc comments of our port (`projector.ts:37-84`, `session-read.ts:12-30`); the Codex source was not reopened for this paper.

## Who uses what

| User                                                      | Uses                                                                 |
| --------------------------------------------------------- | -------------------------------------------------------------------- |
| `@deepagents/agent` (engine)                              | every export; 87 import edges after the move (plan, `packages3.mjs`) |
| `@deepagents/team`                                        | `ConversationId`, `AgentThread`, `AgentPath`; 5 import edges         |
| Meddit (`apps/backend/src/routes/answer-rating.route.ts`) | `TurnNotFoundError`: one import line, in the one bump at the end     |
| demos, `apps/docs`, `packages/devtool`                    | the moved names they import today; they switch in the move commit    |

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
