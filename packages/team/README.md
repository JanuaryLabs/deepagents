# @deepagents/team

> **Design ruled on 2026-12-16 (#8732).** The code lives in this package (moved 2026-12-16, step 5 of #8732).

The Codex multi-agent tools an agent gets (`spawn_agent`, `send_message`, `followup_task`, `list_agents`, `interrupt_agent`, `wait_agent`), the mailbox that carries messages between agents, and the one seam an engine implements to run them: `TeamControl`. The owner ruled on 2026-12-16 (#8732 DECIDED) that the team must be able to sit on our engine, on eve's native tasks, or on a Codex emulation; on 2026-12-16 (#8794) the owner chose the Codex emulation (option B) for eve.

## Scope

| Now (first release)                                                                          | Later                                                                                                                | Never                                                                                                            |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `Team` and its capabilities, tool exposure and namespace, wait bounds                        | A `TeamControl` over eve's native tasks (the Codex emulation shipped as `@deepagents/eve`'s `eveTeamControl`, #8799) | Pushing turns, admission, the concurrency gate: the engine owns them (`MailboxCoordinator`, `AgentControlPlane`) |
| `TeamControl` (the six verbs), the narrowed `AgentActor`, `AgentToolContext`                 |                                                                                                                      | Any import of `@deepagents/agent` or of context's stream symbols (sessions ADRs 0001, 0003)                      |
| The mailbox store (Postgres, SQLite) and the communication types                             |                                                                                                                      |                                                                                                                  |
| The history forker and `ForkTurns`; the `listedAgent*` wire schemas; `AgentThreadLimitError` |                                                                                                                      |                                                                                                                  |

## Give an agent a team

```ts
import { EmbeddedAgentStorage, defineStack } from '@deepagents/agent';
import { Team } from '@deepagents/team';

export default defineStack(async (resources) => {
  await EmbeddedAgentStorage.install({ directory: import.meta.dirname });
  return {
    storage: resources.use(
      await EmbeddedAgentStorage.open({ directory: import.meta.dirname }),
    ),
    clock: globalThis,
    multiAgent: Team.codex({ multiAgentMode: 'proactive' }),
  };
});
```

This is the old engine's team wiring that `demo/zukhruf-research-bot` used before it moved to eve, with its imports split. The root agent's `subagents` are the agent types `spawn_agent` offers.

## Keep mail in a database

```ts
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';

import { MailboxStore } from '@deepagents/team';

const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
  schema: 'public',
});
const mailbox = new MailboxStore(database);
await mailbox.enqueue(communication);
```

The host builds the database, a `PostgresDatabase` or a `SqliteDatabase` of `@zukhruf/database`, and closes its connection. The mailbox makes its tables before its first statement and keeps their rows; over a database with `migrate: false` it only checks them (`SchemaDriftError`). `provision()` does it earlier, for a deploy step or before a transaction: `mailbox.bind(transaction)`, on Postgres alone, gives the same mailbox, on the tables of its own schema, inside a `database.transaction`, and makes no tables. Every verb takes `{ signal }` last.

## Run the team on an engine

The engine implements `TeamControl` and hands each team tool an `AgentToolContext`:

```ts
import type { AgentToolContext, TeamControl } from '@deepagents/team';

class AgentControlPlane implements TeamControl {
  /* spawn, sendMessage, followupTask, listAgents, interruptAgent, waitForMailbox */
}

const context: AgentToolContext = {
  controlPlane,
  actor: { turn, thread, declaration },
};
```

## The seam, on paper

The six method signatures `AgentControlPlane` implements (`packages/agent/src/control-plane/agent-control-plane.ts:247-429`); the actor type settled in step 4 (Open, below):

```ts
export interface TeamControl {
  spawn(actor: AgentActor, input: SpawnAgentInput): Promise<SpawnAgentOutput>;
  sendMessage(
    actor: AgentActor,
    input: { target: string; message: string },
  ): Promise<{ target: string }>;
  followupTask(
    actor: AgentActor,
    input: { target: string; message: string },
  ): Promise<{ target: string }>;
  listAgents(
    actor: AgentActor,
    pathPrefix?: string,
  ): Promise<{ agents: ListedAgent[] }>;
  interruptAgent(
    actor: AgentActor,
    input: { target: string },
  ): Promise<{ previous_status: ListedAgentStatus }>;
  waitForMailbox(
    actor: AgentActor,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<boolean>;
}

export type AgentToolContext = {
  controlPlane: TeamControl;
  actor: AgentActor;
};
```

What reads which field of the actor (grep `actor\.` over `src/*.ts` and `agent-control-plane.ts`, step 4, 2026-12-16):

| Reader                           | Reads                                                                                                                                                     |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the team tools (`src/**`)        | `actor.declaration.subagents[].name` and `.description`, for `spawn_agent`'s description (`spawn-agent.ts:42`); every other tool passes the actor through |
| the engine (`AgentControlPlane`) | `actor.thread`, `actor.turn.streamId`, `actor.declaration.name` and a subagent's `name` (`agent-control-plane.ts:247-262`)                                |

## Imports

One import, `@deepagents/team`. No subpath: the host builds the database of the mailbox and installs its driver, and `node:sqlite` is built in.

| Group          | Exports                                                                                                                                                                                                                       | Public in `@deepagents/agent` before the move |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Team           | `Team`, `TeamOptions`, `MultiAgentMode`, `Role`, `Spawning`, `DirectMessaging`, `Supervision`, `Waiting`, `WaitBounds`, `ToolExposure`, `DirectTools`, `CodeModeTools`, `ToolNamespace`                                       | all                                           |
| Seam           | `TeamControl`, `AgentActor`, `AgentToolContext`, `SpawnAgentInput`, `SpawnAgentOutput`                                                                                                                                        | none (`TeamControl` is new)                   |
| Listed agents  | `ListedAgent`, `ListedAgentStatus`, `listedAgentSchema`, `listedAgentStatusSchema`                                                                                                                                            | none                                          |
| Mailbox        | `MailboxStore`, `TransactionalMailboxStore`, `MailboxEnqueueResult`, `MailboxEndTurnResult`                                                                                                                                   | all                                           |
| Communications | `InterAgentCommunication`, `NewInterAgentCommunication`, `InterAgentCommunicationTypes`, `InterAgentCommunicationType`, `MessageDeliveryModes`, `MessageDeliveryMode`, `createInterAgentCommunication`, `assertCommunication` | all                                           |
| History fork   | `AgentHistoryForker`, `ForkTurns`                                                                                                                                                                                             | none                                          |
| Errors         | `AgentThreadLimitError`                                                                                                                                                                                                       | all                                           |

37 exports: 26 were public in `@deepagents/agent` before the move, 10 the engine imported by relative path (sessions ADR 0006), and `TeamControl`, the one new name. Every other name is today's (sessions ADR 0002). `ConversationId` is imported from `@deepagents/sessions`, not re-exported here.

## Where each export comes from

| Export                                                                                    | File under `packages/team/src`                                                  |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `Team` and its capabilities, exposure, namespace, wait bounds, `Role`, `AgentToolContext` | `*.ts`                                                                          |
| `TeamControl`, `AgentActor`, `SpawnAgentInput`, `SpawnAgentOutput`                        | `team-control.ts`; `AgentControlPlane` stays in the engine                      |
| `ListedAgent`, `ListedAgentStatus`, the two schemas                                       | `listed-agent.ts`; `AgentStatusProjector` stays                                 |
| the mailbox store, its drivers and their DDL (internal), `communicationSchema` (internal) | `mailbox/{mailbox-store,ddl.*,communication-schema}.ts`, `mailbox/drivers/*.ts` |
| the communication types, the two results of the mailbox                                   | `mailbox/types.ts`; `ConversationId` is in sessions                             |
| `AgentHistoryForker`, `ForkTurns`                                                         | `agent-history-forker.ts`, `fork-turns.ts`                                      |
| `AgentThreadLimitError`                                                                   | `agent-thread-limit-error.ts`                                                   |

What stays in the engine: `AgentControlPlane` (implements `TeamControl`), `MessageIdReusedError` and `StaleTurnError` (only the engine's enqueue throws them, `agent-control-plane.ts:155`, `:224`, and only the HTTP turn routes map them), `MailboxCoordinator`, `AgentResidency`, `AgentStatusProjector`, `AgentDeclarationRegistry`, and every test that drives `AgentRuntime` (`multi-agent`, `spawn-agent`, `fork-turns`, `mailbox.defects`, `mailbox.postgres-stack`, `mailbox.runtime`). The tests that moved with the code are `test/mailbox.integration.test.ts`, `test/mailbox.existing-file.integration.test.ts` and `test/mailbox.postgres-transaction.integration.test.ts`; they import only mailbox names and `@deepagents/context`.

## Errors

| Error                   | When                                 | What the caller does |
| ----------------------- | ------------------------------------ | -------------------- |
| `AgentThreadLimitError` | the team's concurrency limit is full | wait or retry later  |

The engine throws it (`mailbox/coordinator.ts:61`, `agent-control-plane.ts:160`, `approval-controller.ts:220`) and imports the class from here.

## Dependencies

- Runtime: `@deepagents/sessions`, `@deepagents/context`, `ai`, `@ai-sdk/code-mode`, `zod`, `uuid`, `@zukhruf/database` (types: the database that the host builds for the mailbox), `@zukhruf/sql` (`quoteIdentifier` in the Postgres driver of the mailbox), `@zukhruf/sqlite-transaction` (its SQLite driver).
- The direction rule: the engine imports this package; this package never imports `@deepagents/agent` or `@deepagents/providers`, and never context's stream symbols (sessions ADRs 0001, 0003).

## Decisions

| ADR                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Decision                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| [0001](./docs/adr/0001-the-team-package-owns-the-codex-collaboration-tools-and-the-mailbox.md)                                                                                                                                                                                                                                                                                                                                                          | what this package owns                                   |
| [0002](./docs/adr/0002-teamcontrol-the-six-codex-verbs-is-the-teams-only-seam.md)                                                                                                                                                                                                                                                                                                                                                                       | `TeamControl` is the only seam, and `AgentActor` narrows |
| sessions [0001](../sessions/docs/adr/0001-the-engine-stays-in-deepagents-agent-and-three-gap-packages-depend-away-from-it.md), [0002](../sessions/docs/adr/0002-the-move-renames-no-export-and-keeps-no-re-export-in-deepagents-agent.md), [0003](../sessions/docs/adr/0003-context-keeps-its-stream-module-and-a-lint-rule-bans-gap-packages-from-it.md), [0006](../sessions/docs/adr/0006-modules-the-engine-imported-by-path-become-root-exports.md) | the cross-package decisions                              |

## Open

| Question                                                                                                                                                                           | The probe that settles it                                                                                                                                                                                                                                                                                                    | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The exact `TeamControl` signature: how `AgentActor` narrows. Candidates: (A) a non-generic `AgentActor`; (B) `TeamControl<Actor extends TeamActor>` and `AgentToolContext<Actor>`. | Step 4 (2026-12-16) wrote (A) in `packages/agent/src/team/team-control.ts` (now `packages/team/src/team-control.ts`), made `AgentControlPlane implements TeamControl` and ran `npx nx run @deepagents/agent:typecheck`, `tsc -p tsconfig.spec.json` and the `spawn-agent`, `multi-agent` and `fork-turns` integration tests. | SETTLED: (A), no generic, no cast, no `any`: `AgentActor = { turn: { streamId }; thread: AgentThread; declaration: { name; subagents?: readonly { name; description? }[] } }`. The engine never needed the full child `AgentDeclaration`: `spawn` reads only the child's `name` (it records `declarationName`), and `resolve` already finds the declaration by name in `AgentDeclarationRegistry` on the child's first turn. The engine's other read, `turn.chatId` for `list_agents`' "the caller is running", now reads `actor.thread.conversation` (`AgentStatusProjector.projectListedAgent(caller: ConversationId, …)`), the same chat by construction (`resolve` builds the thread from the turn's conversation). (B) was not needed. |

## The same concepts in other systems

| Here           | Codex (parity target)                                                                          | eve 1.16.0 (#7360 probe)             |
| -------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------ |
| the six tools  | `spawn_agent`, `send_message`, `followup_task`, `list_agents`, `interrupt_agent`, `wait_agent` | native tasks, or the Codex emulation |
| `TeamControl`  | the thread manager the tools sit on                                                            | the adapter written at migration     |
| `MailboxStore` | the inter-agent mailbox                                                                        | no native equivalent; ours stays     |
| `ForkTurns`    | `fork_turns: none \| all`                                                                      |                                      |

Codex names come from our port's tool names and comments; the Codex source was not reopened for this paper.

## Who uses what

| User                                                                             | Uses                                                                                                                                                                   |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@deepagents/agent` (engine)                                                     | every export; 31 import edges after the move (plan, `packages3.mjs`, with the two turn errors left in the engine)                                                      |
| Meddit (`apps/backend/src/agent/stack.ts`, evals `answer-compare/src/answer.ts`) | `Team`, `Spawning`                                                                                                                                                     |
| dynamic-subagents (`packages/runtime/src/stack.ts`)                              | team names, at the final bump                                                                                                                                          |
| `@deepagents/eve` (`packages/eve/src/team`)                                      | `Team`, `Spawning`, `TeamControl`, `MailboxStore`, `AgentActor`, `AgentToolContext`, `AgentThreadLimitError`, `InterAgentCommunicationTypes`, the spawn and list types |
| demos, `apps/docs`, `packages/devtool`                                           | the moved names, from this package since the move commit                                                                                                               |

## What changes for a caller

Before:

```ts
import { Spawning, Team, defineStack } from '@deepagents/agent';
```

After:

```ts
import { defineStack } from '@deepagents/agent';
import { Spawning, Team } from '@deepagents/team';
```

`@deepagents/agent` keeps no re-export (sessions ADR 0002).
