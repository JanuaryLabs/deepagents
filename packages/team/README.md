# @deepagents/team

> **Design for review (#8732, 2026-12-16).** This folder holds the API on paper and nothing else. The code still lives in `@deepagents/agent` (`packages/agent/src/collaboration`, `mailbox`, `control-plane`). It moves only after the review (step 5 of #8732).

The Codex multi-agent tools an agent gets (`spawn_agent`, `send_message`, `followup_task`, `list_agents`, `interrupt_agent`, `wait_agent`), the mailbox that carries messages between agents, and the one seam an engine implements to run them: `TeamControl`. The owner ruled on 2026-12-16 (#8732 DECIDED) that the team must be able to sit on our engine, on eve's native tasks, or on a Codex emulation, decided at migration time.

## Scope

| Now (first release)                                                                          | Later                                                                            | Never                                                                                                            |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `Team` and its capabilities, tool exposure and namespace, wait bounds                        | A `TeamControl` over eve's native tasks, or the ~90-line Codex emulation (#7360) | Pushing turns, admission, the concurrency gate: the engine owns them (`MailboxCoordinator`, `AgentControlPlane`) |
| `TeamControl` (the six verbs), the narrowed `AgentActor`, `AgentToolContext`                 |                                                                                  | Any import of `@deepagents/agent` or of context's stream symbols (sessions ADRs 0001, 0003)                      |
| The mailbox stores (Postgres, SQLite) and the communication types                            |                                                                                  |                                                                                                                  |
| The history forker and `ForkTurns`; the `listedAgent*` wire schemas; `AgentThreadLimitError` |                                                                                  |                                                                                                                  |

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

This is `demo/zukhruf-research-bot/stack.ts` with its imports split. The root agent's `subagents` are the agent types `spawn_agent` offers.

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

Today's six method signatures on `AgentControlPlane` (`agent-control-plane.ts:246-434`), unchanged; only the actor type is open (below):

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

What reads which field of the actor (grep `actor\.` over `collaboration/*.ts` and `agent-control-plane.ts`, 2026-12-16):

| Reader                              | Reads                                                                                                                                                     |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the team tools (`collaboration/**`) | `actor.declaration.subagents[].name` and `.description`, for `spawn_agent`'s description (`spawn-agent.ts:42`); every other tool passes the actor through |
| the engine (`AgentControlPlane`)    | `actor.thread`, `actor.turn`, and the full `AgentDeclaration` of a subagent (`agent-control-plane.ts:250`)                                                |

## Imports

One import, `@deepagents/team`. No subpath: `pg` is a type-only import of the Postgres mailbox store, and `node:sqlite` is built in.

| Group          | Exports                                                                                                                                                                                                                       | Public in `@deepagents/agent` today |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Team           | `Team`, `TeamOptions`, `MultiAgentMode`, `Role`, `Spawning`, `DirectMessaging`, `Supervision`, `Waiting`, `WaitBounds`, `ToolExposure`, `DirectTools`, `CodeModeTools`, `ToolNamespace`                                       | all                                 |
| Seam           | `TeamControl`, `AgentActor`, `AgentToolContext`, `SpawnAgentInput`, `SpawnAgentOutput`                                                                                                                                        | none (`TeamControl` is new)         |
| Listed agents  | `ListedAgent`, `ListedAgentStatus`, `listedAgentSchema`, `listedAgentStatusSchema`                                                                                                                                            | none                                |
| Mailbox        | `MailboxStore`, `TransactionalMailboxStore`, `MailboxEnqueueResult`, `MailboxEndTurnResult`, `PostgresMailboxStore`, `PostgresMailboxStoreOptions`, `SqliteMailboxStore`                                                      | all                                 |
| Communications | `InterAgentCommunication`, `NewInterAgentCommunication`, `InterAgentCommunicationTypes`, `InterAgentCommunicationType`, `MessageDeliveryModes`, `MessageDeliveryMode`, `createInterAgentCommunication`, `assertCommunication` | all                                 |
| History fork   | `AgentHistoryForker`, `ForkTurns`                                                                                                                                                                                             | none                                |
| Errors         | `AgentThreadLimitError`, `MessageIdReusedError`, `StaleTurnError`                                                                                                                                                             | all                                 |

42 exports: 31 public in `@deepagents/agent` today, 10 the engine imported by relative path (sessions ADR 0006), and `TeamControl`, the one new name. Every other name is today's (sessions ADR 0002). `ConversationId` is imported from `@deepagents/sessions`, not re-exported here.

## Where each export comes from

| Export                                                                                    | Today's file under `packages/agent/src`                                               |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `Team` and its capabilities, exposure, namespace, wait bounds, `Role`, `AgentToolContext` | `collaboration/**`                                                                    |
| `AgentActor`, `SpawnAgentInput`, `SpawnAgentOutput`                                       | `control-plane/agent-control-plane.ts:54-69`; `AgentControlPlane` stays in the engine |
| `ListedAgent`, `ListedAgentStatus`, the two schemas                                       | `control-plane/agent-status-projector.ts:22-37`; `AgentStatusProjector` stays         |
| the mailbox stores and their DDL (internal), `communicationSchema` (internal)             | `mailbox/{store,postgres.store,sqlite.store,ddl.*,communication-schema}.ts`           |
| the communication types                                                                   | `mailbox/types.ts:9-70`; `ConversationId` goes to sessions                            |
| `AgentHistoryForker`, `ForkTurns`                                                         | `control-plane/agent-history-forker.ts`, `control-plane/fork-turns.ts`                |
| the three errors                                                                          | `control-plane/{agent-thread-limit,message-id-reused,stale-turn}-error.ts`            |

What stays in the engine: `AgentControlPlane` (implements `TeamControl`), `MailboxCoordinator`, `AgentResidency`, `AgentStatusProjector`, `AgentDeclarationRegistry`, and every test that drives `AgentRuntime` (`multi-agent`, `spawn-agent`, `fork-turns`, `mailbox.defects`, `mailbox.postgres-stack`, `mailbox.runtime`). The tests that move: `mailbox.integration`, `mailbox.existing-file.integration` and `mailbox.postgres-transaction.integration`; they import only mailbox names and `@deepagents/context`.

## Errors

| Error                   | When                                                   | What the caller does   |
| ----------------------- | ------------------------------------------------------ | ---------------------- |
| `AgentThreadLimitError` | the team's concurrency limit is full                   | wait or retry later    |
| `MessageIdReusedError`  | a request reuses a message id with a different message | send a new id          |
| `StaleTurnError`        | a continuation names a turn that is no longer the head | read the session again |

The engine throws all three (`mailbox/coordinator.ts:61`, `agent-control-plane.ts:156`, `:161`, `:223`, `approval-controller.ts:235`) and imports the classes from here.

## Dependencies

- Runtime: `@deepagents/sessions`, `@deepagents/context`, `ai`, `@ai-sdk/code-mode`, `zod`, `uuid`, `@zukhruf/schema-drift`, `@zukhruf/sqlite-transaction`, `pg` as an optional peer (a type).
- The direction rule: the engine imports this package; this package never imports `@deepagents/agent` or `@deepagents/providers`, and never context's stream symbols (sessions ADRs 0001, 0003).

## Decisions

| ADR                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Decision                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| [0001](./docs/adr/0001-the-team-package-owns-the-codex-collaboration-tools-and-the-mailbox.md)                                                                                                                                                                                                                                                                                                                                                          | what this package owns                                   |
| [0002](./docs/adr/0002-teamcontrol-the-six-codex-verbs-is-the-teams-only-seam.md)                                                                                                                                                                                                                                                                                                                                                                       | `TeamControl` is the only seam, and `AgentActor` narrows |
| sessions [0001](../sessions/docs/adr/0001-the-engine-stays-in-deepagents-agent-and-three-gap-packages-depend-away-from-it.md), [0002](../sessions/docs/adr/0002-the-move-renames-no-export-and-keeps-no-re-export-in-deepagents-agent.md), [0003](../sessions/docs/adr/0003-context-keeps-its-stream-module-and-a-lint-rule-bans-gap-packages-from-it.md), [0006](../sessions/docs/adr/0006-modules-the-engine-imported-by-path-become-root-exports.md) | the cross-package decisions                              |

## Open

| Question                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | The probe that settles it                                                                                                                                                                                                                                                                                                                                            | What each result decides                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The exact `TeamControl` signature: how `AgentActor` narrows. The team reads only `declaration.subagents[].name/description`; the engine needs the full `AgentDeclaration`, `thread` and `turn`. Candidates: (A) a non-generic `AgentActor` with `declaration: { name; description?; subagents?: readonly … }`, which `AgentControlPlane` accepts through method-parameter bivariance and resolves the child declaration through `AgentDeclarationRegistry` by name; (B) `TeamControl<Actor extends TeamActor>` and `AgentToolContext<Actor>`, generic over the engine's actor. | Write each candidate in a patch file under the scratch folder, apply one at a time, and run `npx nx run @deepagents/agent:typecheck` and the `spawn-agent`, `multi-agent` and `fork-turns` integration tests. For (A), also check that a subagent's name is unique in a declaration graph, as `agent.ts:91-95` says, so a lookup by name finds the same declaration. | Both pass: take (A), the smaller surface (no generic). Only (B) typechecks without a cast: take (B). Neither: the actor stays opaque to the team, and the team's tools take the subagent list as a separate field of `AgentToolContext`. |
| Where `StaleTurnError` and `MessageIdReusedError` belong. The plan puts them here, but only the engine's enqueue throws them (`agent-control-plane.ts:156`, `:223`), only the HTTP turn routes map them, and no team tool can raise them.                                                                                                                                                                                                                                                                                                                                      | none: a placement ruling                                                                                                                                                                                                                                                                                                                                             | Here, as the plan says; or they stay in the engine, and this package has 40 exports. `AgentThreadLimitError` stays here either way: it is the team's concurrency limit.                                                                  |

## The same concepts in other systems

| Here           | Codex (parity target)                                                                          | eve 1.16.0 (#7360 probe)             |
| -------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------ |
| the six tools  | `spawn_agent`, `send_message`, `followup_task`, `list_agents`, `interrupt_agent`, `wait_agent` | native tasks, or the Codex emulation |
| `TeamControl`  | the thread manager the tools sit on                                                            | the adapter written at migration     |
| `MailboxStore` | the inter-agent mailbox                                                                        | no native equivalent; ours stays     |
| `ForkTurns`    | `fork_turns: none \| all`                                                                      |                                      |

Codex names come from our port's tool names and comments; the Codex source was not reopened for this paper.

## Who uses what

| User                                                                             | Uses                                                                 |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `@deepagents/agent` (engine)                                                     | every export; 37 import edges after the move (plan, `packages3.mjs`) |
| Meddit (`apps/backend/src/agent/stack.ts`, evals `answer-compare/src/answer.ts`) | `Team`, `Spawning`                                                   |
| dynamic-subagents (`packages/runtime/src/stack.ts`)                              | team names, at step 5                                                |
| demos, `apps/docs`, `packages/devtool`                                           | the moved names they import today; they switch in the move commit    |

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
