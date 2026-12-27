# @deepagents/eve

> **Ruled (#8794 step 0, 2026-12-16).** The owner accepted all ten ADRs. Steps 1 and 2 of [the plan](../../docs/research/eve-migration-2026-12/migration-plan.md) are built: `/world`, the `ai` bump and `/sandbox` (#8799). Step 3 built `/mirror`: the registry, the lines, the leader, the chat-store projection, the session read and the status feed, and step 4b-a its session operations (history, rename, archive, unarchive, delete, supersede); how it differs from the paper is in ADR 0006's updates, and the API below is the built one. Step 4b-b built `/regenerate`, steps 4b-c, 4b-d and 4b-c3 `/channel` (its turn and session routes, and today's contract for retried submits, archives, deletes and `/info`), step 5 `/team`, step 6a `/schedules` (e4fffcc5), step 6b `/instructions` and step 6c `/uploads` with the channel's upload routes (66ff1a9d); how they differ from the paper is in the updates of ADRs 0007, 0008, 0009 and 0010. Step 6c found the MCP tool-name wrapper not needed: eve's connection tools reach the model only through its catalog tools (`eve__search`, `eve__tool`), so no provider sees a `<conn>__<tool>` name.

The engine host on self-hosted eve. Each subpath is one adapter that plugs a gap package (`@deepagents/sessions`, `@deepagents/team`) or `@deepagents/sandbox` into one eve seam. `@deepagents/providers` needs none. The old engine, `@deepagents/agent`, keeps working beside it and keeps its name; Meddit stays on it (owner ruling 2026-12-17, ADR 0002 update).

Every eve name below was read in `eve@1.16.0`'s `docs/` and `dist/**/*.d.ts`, and every world name in `@workflow/world-postgres@5.6.3`'s `dist/*.d.ts`, both installed in a scratch folder on 2026-12-16. Every gap-package name was read in that package's `src/index.ts`.

## Scope

| Now (steps 1-6 of the plan)                                                                            | Later                                                                             | Never                                                                                          |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `/world`: the Postgres world on the host pool, with boot refusals                                      | no rename: the old engine keeps `@deepagents/agent` (ADR 0002 update 2026-12-17)  | any import of `@deepagents/agent` (the old engine), or the reverse (ADR 0001)                  |
| `/sandbox`: one eve sandbox provider over a `@deepagents/sandbox` environment, or one per team profile |                                                                                   | a permanent engine interface or a `SessionOperations` port (sessions ADR 0005)                 |
| `/mirror`: the session registry, history and the status feed, from eve's streams                       |                                                                                   | eve's own `/eve/v1` routes or `useEveAgent` in our UI: the wire format stays (ADR 0008)        |
| `/regenerate`: regenerate in place, as a compaction strategy                                           |                                                                                   | a session whose retention is not `"default"` (ADR 0006)                                        |
| `/channel`: today's HTTP contract and AI SDK UI-message SSE                                            |                                                                                   | authored `agent/schedules/` in a consumer (ADR 0010)                                           |
| `/team`: the Codex team emulation behind `TeamControl` (option B)                                      |                                                                                   | eve tasks as the team (option A) or eve's built-in agent tools as the team (option C)          |
| `/schedules`: dynamic schedules on a Postgres `ScheduleProvider`                                       |                                                                                   | deleting context `lib/stream` or `@deepagents/compaction` (owner decision 4)                   |
| `/instructions`: context fragments and reminders as eve dynamic instructions                           |                                                                                   |                                                                                                |
| `/uploads`: the composer's uploads in the session's sandbox, served by `/channel`                      | `Uploads.publish` (the old `publish_upload` tool), once a consumer names the need | an MCP tool-name wrapper: eve's catalog keeps `<conn>__<tool>` out of the provider's tool list |

## Serve an agent from several processes

Each host keeps a small local workspace package, `world/`, because eve imports the world by a package specifier and calls its factory with no arguments (probe-setup, Refusal 2). It builds the pool, so the host owns it.

```ts
// world/index.ts (a host's local package, selected as `experimental.workflow.world: 'world'`)
import pg from 'pg';

import { createHostWorld } from '@deepagents/eve/world';

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
});

export default function createWorld() {
  return createHostWorld({
    pool,
    deploymentId: process.env.WORKFLOW_POSTGRES_DEPLOYMENT_ID ?? '',
    queueConcurrency: 18,
    jobLockStaleSeconds: 30,
    env: process.env,
  });
}
```

```ts
// agent/agent.ts
import { defineAgent } from 'eve';

export default defineAgent({
  model,
  experimental: {
    workflow: { world: 'world', retention: 'default' },
    compaction: regenerateCompaction(marks),
  },
});
```

## Run sessions in our sandboxes

```ts
// agent/sandbox.ts
import { DeepagentsSandbox } from '@deepagents/eve/sandbox';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

export const environment = DeepagentsSandbox.environment({
  environment: new DockerSandboxEnvironment(dockerOptions),
  idleTimeoutMs: 300_000,
});
```

## Serve today's HTTP contract

```ts
// agent/channels/deepagents.ts
import { deepagentsChannel } from '@deepagents/eve/channel';

export default deepagentsChannel({
  pool,
  mirror,
  client,
  marks,
  auth: [jwtHmac(jwt)],
});
```

The target: a client that speaks `@deepagents/agent/http` today (react-genai's transport, devtool, Meddit) speaks to this channel unchanged. Where it still differs (ADR 0008's updates): turn status has no `startedAt` or `finishedAt`; client tools and elements in the body are not passed to eve; a message sent while a turn runs answers its `202` once that turn ends, and a message queued behind a turn the session's archive interrupts answers `409 zukhruf/session-archived` rather than a `202` for a turn that never runs; a message id that is empty or over 256 characters is a `400 api/validation-failed`; `/events` hears every agent's chats on a shared mirror schema; an upload starts a new conversation's session, so the chat is in `/history` before its first message.

## The API

### `@deepagents/eve/world`

```ts
import type { createWorld } from '@workflow/world-postgres';
import type pg from 'pg';

export interface HostWorldOptions {
  /** The world's own pool, sized for Graphile Worker: max >= queueConcurrency + 2. Never ended here. */
  readonly pool: pg.Pool;
  /** Unique per build. Required: an unpinned world strands sessions on upgrade. */
  readonly deploymentId: string;
  readonly queueConcurrency: number;
  /** Same value on every process; eve's docs give 30 for more than one process. */
  readonly jobLockStaleSeconds: number;
  /** Read only to refuse world settings that break this design. */
  readonly env: NodeJS.ProcessEnv;
}

/** world-postgres's own world, whose `start()` first runs the connection budget check. */
export type HostWorld = ReturnType<typeof createWorld>;

export function createHostWorld(options: HostWorldOptions): HostWorld;

/** The connections the given pools hold in one process: each pool's max, plus the world's 2 LISTEN clients. */
export function connectionBudget(world: pg.Pool, ...others: pg.Pool[]): number;

export class WorldBootError extends Error {
  readonly detail:
    | { readonly reason: 'deployment-id'; readonly deploymentId: string }
    | {
        readonly reason: 'pool';
        readonly max: number;
        readonly queueConcurrency: number;
      }
    | {
        readonly reason: 'connection-budget';
        readonly free: number;
        readonly needed: number;
      }
    | { readonly reason: 'setting'; readonly name: string };
}
```

| Call                      | What happens underneath                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createHostWorld(o)`      | refuses an empty id or `latest`, `queueConcurrency > pool.options.max - 2`, and any of `WORKFLOW_POSTGRES_DATA_RETENTION_DAYS`, `WORKFLOW_POSTGRES_METADATA_RETENTION_DAYS`, `WORKFLOW_POSTGRES_INVOKE`, `WORKFLOW_POSTGRES_SKIP_WORKERS` set in `env`; then calls world-postgres `createWorld({ pool, deploymentId, queueConcurrency, jobLockStaleSeconds })`, which refuses the other bad ids itself (`assertValidDeploymentId`) |
| `world.start()`           | reads `max_connections` and the connections in use; refuses when the free ones are below `connectionBudget`; then world-postgres `start()`                                                                                                                                                                                                                                                                                         |
| `connectionBudget(w, …o)` | the sum of each pool's `options.max`, plus 2                                                                                                                                                                                                                                                                                                                                                                                       |

ADRs 0003, 0004.

### `@deepagents/eve/sandbox`

```ts
import type { SandboxEnvironment, SandboxSession } from 'eve/sandbox';
import type { WithPrepareOption } from 'eve/sandbox/provider';

import type { StoppableSandboxEnvironment } from '@deepagents/sandbox';

export interface DeepagentsSandboxOptions {
  readonly environment: StoppableSandboxEnvironment;
}

/** Where each profile's sessions live, by profile name. */
export interface DeepagentsProfileSandboxOptions {
  readonly environments: Readonly<Record<string, StoppableSandboxEnvironment>>;
}

export interface DeepagentsSandboxProfile {
  readonly profile: string;
}

/** `prepare` met an environment that builds no template, for an agent that needs one. */
export class SandboxTemplateUnsupportedError extends Error {
  readonly backend: string;
}

export const DeepagentsSandbox: {
  readonly name: string;
  environment(
    options: WithPrepareOption<DeepagentsSandboxOptions, SandboxSession>,
  ): SandboxEnvironment<undefined, SandboxSession>;
  environment(
    options: WithPrepareOption<DeepagentsProfileSandboxOptions, SandboxSession>,
  ): SandboxEnvironment<DeepagentsSandboxProfile, SandboxSession>;
};
```

Named like eve's own `DockerSandbox` (`eve/sandbox/docker`). It is the provider `defineSandboxProvider` returns, typed by its two forms: one `environment` for every session, opened with `environment.open()`, or `environments` by profile, opened with `environment.open({ profile })` (`teamProfiles(...).sandbox` does). eve allows one environment per sandbox file, so a team's profiles share this one provider environment; the session's state keeps its profile, `{ chatId, userId, profile }`, and `resume`, `onSessionIdle` and `onSessionEnd` reach that profile's environment. A state whose profile no environment names any more resumes as `SandboxSessionGoneError`, and a session eve saved no state of is stopped or deleted in every environment.

An agent with workspace files (`agent/sandbox/workspace/`), skill files or a sandbox `prepare` needs a template, which `eve build` makes and every new session's sandbox starts from, as eve's own Docker provider does. `prepare` builds one per distinct environment with `SandboxTemplateEnvironment.buildTemplate` (`@deepagents/sandbox`): in a build sandbox of no chat, eve writes the workspace files to its workspace root and the skill files to `$HOME/.agents/skills`, then runs the authored `prepare`; the sandbox is captured, so the authored `prepare` runs once per template, not once per session. The key is `ctx.templateKey({ provider: 'deepagents', version: 1 })`, which changes with the files and the sandbox file's source; the environment folds its own base into the template's name, so profile environments on one base share one template. Every profile gets the same files, as eve 1.16.0 gives a profile no skill files of its own. Only Docker implements `SandboxTemplateEnvironment`; for an agent that needs a template, another backend fails the build with `SandboxTemplateUnsupportedError`. A template lives on the engine that built it: a deployment whose replicas reach another engine builds it there too.

| eve calls                                                  | What happens underneath                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start(ctx, undefined, artifact)`                          | `environment.open({ chatId: ctx.session.id, userId: initiator.principalId })`, on `environment.withTemplate(artifact.templates[profile])` when the build made templates; state is that `{ chatId, userId }`; a session with no initiator is refused (R5); a template the engine no longer has, or none for the profile, is eve's `SandboxTemplateNotProvisionedError` |
| `resume(ctx, artifact, state)`                             | `environment.resume(state)` (sandbox ADR 0007), which never creates; its `SandboxNotFoundError` becomes eve's `SandboxSessionGoneError`                                                                                                                                                                                                                               |
| `onSessionIdle(ctx, state, { signal })`                    | `environment.stop(state)`, or the session's chat when eve saved no state                                                                                                                                                                                                                                                                                              |
| `onSessionEnd(ctx, state, { reason })`                     | `environment.delete(state)`, or the session's chat when eve saved no state, for every `reason`, known or not                                                                                                                                                                                                                                                          |
| `connection.stop()`                                        | `environment.stop(chat)`                                                                                                                                                                                                                                                                                                                                              |
| `connection.close()`                                       | `ChatSandbox.close()`                                                                                                                                                                                                                                                                                                                                                 |
| `connection.spawn`, `readFile`, `writeFiles`, `removePath` | the AI SDK session methods of `ChatSandbox`: `spawn` with `SANDBOX_AGENT_ENV` beneath the call's `env`, `readFile`, `writeBinaryFile` per file, a `run` of `rm`                                                                                                                                                                                                       |
| `connection.workspaceRoot`                                 | `ChatSandbox.defaultWorkingDirectory`                                                                                                                                                                                                                                                                                                                                 |
| `prepare(ctx)`                                             | `null` when `ctx.isEmpty`; otherwise `{ templates }`, each profile's template by name (`''` for the one environment), from `buildTemplate({ key, prepare: (sandbox) => ctx.populate(connection) })` once per distinct environment (R6, done)                                                                                                                          |

ADR 0005.

### `@deepagents/eve/mirror`

```ts
import type { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';
import type { HttpBasicCredentials } from 'eve/channels/auth';
import type { EveChannel } from 'eve/channels/eve';
import type { Client, SessionStreamEvent } from 'eve/client';
import type { InstrumentationProvider } from 'eve/instrumentation';
import type pg from 'pg';

import type {
  AgentHistoryItem,
  AgentThread,
  ConversationId,
  ConversationStatusEvent,
  SessionRead,
  SessionTurnStatus,
} from '@deepagents/sessions';

/** Ours for an eve turn: the id `read().turns`, the 202 and `…/turn/:turnId` use. */
export function agentTurnId(
  conversation: ConversationId,
  sessionId: string,
  turnId: string,
): string;

export interface MirroredTurn {
  /** eve's: `cancel({ turnId })` and a regenerate mark take it. */
  readonly turnId: string;
  readonly agentTurnId: string;
  /** The line of its `turn.started`, where a reader resumes the turn. */
  readonly line: number;
  readonly status: SessionTurnStatus;
}

export interface MirroredSession {
  readonly sessionId: string;
  /** The agent its tree's root was registered for: agents can share one mirror schema. */
  readonly agentName: string;
  /** Absent while its tree is not archived. */
  readonly archivedAt?: number;
  /** Absent before the first turn. */
  readonly latest?: MirroredTurn;
}

/** A person's message the channel sent to eve, by the client's message id. */
export interface AdmittedMessage {
  readonly digest: string;
  readonly deliveryId: string;
  /** Absent until the channel saw eve consume it. */
  readonly turnId?: string;
}

/** What the channel is about to send to a session, stored before eve gets it. */
export type OutgoingContent = {
  readonly kind: 'message';
  readonly message: UIMessage;
  readonly digest: string;
};
export interface Outgoing {
  /** eve's `idempotencyKey` for the send, and for every repeat of it. */
  readonly key: string;
  readonly content: OutgoingContent;
  /** The line after eve's tail when it was admitted. */
  readonly from: number;
}

/** What an event says of its session's activity; the channel waits on it too. */
export type TurnActivity =
  | { readonly kind: 'running' }
  | { readonly kind: 'paused' }
  | {
      readonly kind: 'settled';
      readonly outcome: 'completed' | 'failed' | 'cancelled';
    };
export function turnActivity(
  event: SessionStreamEvent,
): TurnActivity | undefined;

export interface SessionMirrorOptions {
  /** A host pool on the world's database: the registry, lines, turns, feed, the chat store, the tombstones, the leader lock and the runs' retention. Never ended here. */
  readonly pool: pg.Pool;
  readonly client: Client;
  /** Of the mirror's tables, the chat store's, the tombstones' and the lock's sequence. Default: `public`. */
  readonly schema?: string;
}

export class SessionMirror implements AsyncDisposable {
  /** The mirror's tables; the host applies it with `rows: 'keep'`, and calls `provision()` of a `ContextStore` and a `DeletedConversationStore` on that schema, and of a `MailboxStore` when the app has a team, before the mirror opens. The mirror only checks the mailbox's tables, at a team child's final answer. The mailbox that the host gives the team makes missing ones at its first use, or only checks them too when its database has `migrate: false`: then this step alone makes them. The leader lock needs no step: its store makes its sequence in the schema at its first operation, so the pool's role needs `CREATE` on the schema. */
  static declaration(schema?: string): PostgresDeclaration;
  /** Checks the schema (no DDL) and opens the mirror, its chat store and its tombstones on the pool, in that order. Disposal stops `run` and every subscription; the pool stays open. */
  static open(options: SessionMirrorOptions): Promise<SessionMirror>;
  /** Throws `ConversationNotFoundError` for a deleted chat id, so the channel starts no eve session for it. */
  refuseDeleted(conversation: ConversationId): Promise<void>;
  /** Before the first send: writes the root's `AgentThread` and follows the session's lines from line 0. Throws `ConversationNotFoundError` for a deleted chat id. */
  register(root: {
    readonly sessionId: string;
    readonly conversation: ConversationId;
    /** The session's agent, as eve's `describe()` names it. */
    readonly agentName: string;
  }): Promise<void>;
  /** Before a team child's first send: joins the parent's tree at `parentPath.resolve(taskName)`. Idempotent; throws `AgentThreadLimitError` when the tree holds `residentLimit` children. */
  registerChild(child: {
    readonly sessionId: string;
    readonly parentSessionId: string;
    readonly taskName: string;
    readonly declarationName: string;
    readonly residentLimit: number;
  }): Promise<AgentThread>;
  /** The `AgentThread` of a registered eve session, root or child; `ConversationNotFoundError` for one the mirror does not hold or a deleted tree. */
  thread(sessionId: string): Promise<AgentThread>;
  /** Every member of the thread's tree, root first. */
  members(thread: AgentThread): Promise<AgentThread[]>;
  /** Sessions' `projectSession` over the mirrored chat, with the decided status. */
  read(conversation: ConversationId): Promise<SessionRead>;
  session(conversation: ConversationId): Promise<MirroredSession>;
  /** Throws `TurnNotFoundError` for an id the conversation never issued. */
  turn(
    conversation: ConversationId,
    agentTurnId: string,
  ): Promise<MirroredTurn>;
  /** The message the caller sent with `messageId`, if any. */
  message(
    conversation: ConversationId,
    messageId: string,
  ): Promise<AdmittedMessage | undefined>;
  /** Before the send: stores it; a unique violation while the conversation has an open one. */
  admit(conversation: ConversationId, outgoing: Outgoing): Promise<void>;
  /** The send admitted and never acknowledged, if any. */
  outgoing(conversation: ConversationId): Promise<Outgoing | undefined>;
  /** After the send: eve has it as `deliveryId`. Repeating it changes nothing. */
  sent(
    conversation: ConversationId,
    key: string,
    deliveryId: string,
  ): Promise<void>;
  consumed(
    conversation: ConversationId,
    messageId: string,
    turnId: string,
  ): Promise<void>;
  history(
    userId: string,
    options: { readonly archived: boolean; readonly agentName: string },
  ): Promise<AgentHistoryItem[]>;
  archive(conversation: ConversationId): Promise<void>;
  unarchive(conversation: ConversationId): Promise<AgentHistoryItem>;
  rename(conversation: ConversationId, title: string): Promise<void>;
  delete(conversation: ConversationId): Promise<void>;
  /** `turnId` is eve's: the turn a regenerate supersedes; hidden once eve compacts it away. */
  supersede(conversation: ConversationId, turnId: string): Promise<void>;
  /** Campaigns for the mirror's leadership and, while it leads, follows every open session. */
  run(signal: AbortSignal): Promise<void>;
  /** The status feed, from the shared feed table, on any process; resolves once it listens. */
  subscribe(
    signal: AbortSignal,
  ): Promise<AsyncIterable<ConversationStatusEvent>>;
  [Symbol.asyncDispose](): Promise<void>;
}

export class RetentionNotDefaultError extends Error {
  readonly sessionId: string;
  readonly retention: string;
}

/** eve's own channel for the mirror's operator: every session (`sessionAccess`) and `GET /eve/v1/info` (`allowAgentInfo`). The host exports it from `agent/channels/eve.ts`. */
export function operatorChannel(operator: HttpBasicCredentials): EveChannel;
/** The eve client that signs in as that operator, for `SessionMirror.open` and `deepagentsChannel({ client })`. */
export function operatorClient(
  operator: HttpBasicCredentials,
  baseUrl: string,
): Client;
/** The mirror's leader in every eve process: the default export of a file under `agent/instrumentation/`. */
export function mirrorInstrumentation(
  mirror: () => Promise<SessionMirror>,
): InstrumentationProvider;
```

```ts
// agent/lib/operator.ts
export const operator = {
  username: 'operator',
  password: process.env.OPERATOR_PASSWORD ?? '',
};

// agent/channels/eve.ts
export default operatorChannel(operator);

// agent/lib/mirror.ts: one mirror per process for the channel, the team and the leader
export const client = operatorClient(
  operator,
  `http://127.0.0.1:${process.env.PORT ?? 3000}`,
);
export const mirror = pMemoize(() => SessionMirror.open({ pool, client }));

// agent/instrumentation/mirror.ts: every eve process runs the mirror and one leads
export default mirrorInstrumentation(mirror);
```

| Call                                       | What happens underneath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `register(root)`                           | refuses a tombstoned chat id; reads the run's `$retention` and throws `RetentionNotDefaultError` unless it is `"default"`; in one transaction: opens the chat, gives a root's chat sessions' `AgentThread` named `agentName` (a thread already there stays), and inserts the registry row with cursor 0                                                                                                                                                                                                                                                                                                                                                                                |
| `run(signal)`                              | wins leadership through `@zukhruf/mutex`'s `MutexElection` on its Postgres store; follows each open session with `client.sessions.attach(id).stream({ startIndex: cursor })`; after a follow that committed no line it waits before it follows that session again, 500 ms doubling to 30 s with equal jitter, and a committed line starts the waits over; per whole line, in one transaction under the term's fencing token: the line's rows keyed `(sessionId, line, index)`, the chat projection (user messages with the `metadata.uploads` the message-id map holds for their delivery, one assistant message per turn, tool parts), the turn statuses, the feed row and the cursor |
| `mirrorInstrumentation(mirror)`            | eve's `setup`, once per server process before it listens: opens the mirror, so an open that fails stops eve's startup, and starts `run` without awaiting it. `shutdown`, which eve awaits when the process stops: aborts `run` and awaits it. A `run` that rejects (`RetentionNotDefaultError`) prints the error, sets exit code 1 and stops the process through eve's own SIGTERM path, so `eve start` fails as the process does                                                                                                                                                                                                                                                      |
| on a root's first user message             | the message becomes the thread's preview                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| on `child.opened`                          | registers the child under its parent, with the same retention check, and opens its chat as a member of the parent's tree                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `registerChild(child)`                     | in one transaction, under the tree root's registry row: the retention check, the child's registry row in its parent's tree, its chat (chat id = session id) with its `AgentThread`, and its path in `eve_mirror_team_children` (unique per tree); its lines are followed from line 0                                                                                                                                                                                                                                                                                                                                                                                                   |
| on a team child's `turn.settled`           | a `FINAL_ANSWER` in the parent's `MailboxStore`, in the line's transaction under the line's position key, then `NOTIFY`; none for a cancelled turn or for a child of eve's own (`child.opened`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `thread(sessionId)`, `members(thread)`     | the registry row's `AgentThread`, and the tree's, root first, for the team tools' actor                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| on a line's facts                          | builds `ConversationStatusFacts` from the line's last deciding event and the chain's head, and calls sessions' `decideConversationStatus`; a change is a feed row, with `child` progress for a subagent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| on a tombstoned tree                       | ends the session's follow and writes nothing more                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `read(conversation)`                       | `projectSession` over the chat's chain and the mirrored turn statuses, in one REPEATABLE READ snapshot, so a line that commits during the read shows in none of it; `ConversationNotFoundError` for another owner or a deleted chat                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `session(conversation)`                    | the registry's eve session id, its tree root's agent name and archive mark, and its latest turn row (eve's id, ours, the `turn.started` line, the status), in one REPEATABLE READ snapshot                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `turn(conversation, agentTurnId)`          | the turn row behind our id; `TurnNotFoundError` when the session has none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `history(userId, { archived, agentName })` | the user's registered roots of `agentName` whose chat is there, newest activity first, filtered by the thread's `archivedAt`; each with the chat's title, times and message count, the thread's preview, the decided status and each subagent's progress, as sessions' `AgentHistoryItem` (the `GET /history` wire contract), each read in one REPEATABLE READ snapshot                                                                                                                                                                                                                                                                                                                |
| `archive`, `unarchive`                     | in one transaction: marks every tree member's `AgentThread` and writes an `archived` or `unarchived` feed row for each, the root first; `ConversationArchivedError` or `ConversationNotArchivedError` for the root's wrong state. Stopping running turns is the caller's (`cancel`)                                                                                                                                                                                                                                                                                                                                                                                                    |
| `rename(conversation, title)`              | in one transaction: the trimmed title on the chat, the thread's `titledAt` and a `titled` feed row; `EmptySessionTitleError` for an empty title                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `delete(conversation)`                     | in one transaction: every tree member's chat, lines, turns, messages and open outbox row purged, its tombstone added and a `deleted` feed row, subagents first; the registry rows stay, ended. Ending the eve session is the caller's (`end()`)                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `supersede(conversation, turnId)`          | marks the turn on its registry row, under the row's lock; when the leader commits the session's next completed compaction (`context.settled`), it re-parents the next person's message after the exchange onto the parent of the turn's user message, in the line's transaction, so the re-sent message and its answer replace the exchange in `read`. A compaction that fails records nothing, and the read hides nothing                                                                                                                                                                                                                                                             |
| `admit`, `outgoing`, `sent`                | the outbox, `eve_mirror_outbox`: at most one open send per session, stored before eve gets it, with its key, message and digest, and the line after eve's tail. `sent` acknowledges it in one transaction under the registry row's lock: the outbox row goes, the message goes into `eve_mirror_messages`, and a consumed message projected before that gets its `metadata.uploads`. An open row means the send was not acknowledged: the process died, or a call failed. The next send repeats it first                                                                                                                                                                               |
| `message`, `consumed`                      | the channel's message-id map, `eve_mirror_messages`, written by `sent`: a message id's digest, eve's delivery id, the message's `metadata.uploads` (`uploads`, JSONB) and, once consumed, eve's turn id. `read` puts the uploads back on eve's consumed message by its delivery id                                                                                                                                                                                                                                                                                                                                                                                                     |
| every call but `run` and `subscribe`       | `ConversationNotFoundError` for another owner or a deleted tree; the writes and `supersede` also for a subagent's chat                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `subscribe(signal)`                        | `LISTEN`s and takes its snapshot before it resolves, then reads the feed table from that gap-safe cursor, woken by `LISTEN`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

ADR 0006.

### `@deepagents/eve/regenerate`

```ts
import type { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';
import type { MessageContent } from 'eve/client';
import type { CompactionStrategy } from 'eve/experimental/compaction';
import type { Delivery } from 'eve/sessions';
import type pg from 'pg';

import type { SessionMirror } from '@deepagents/eve/mirror';
import type { ConversationId } from '@deepagents/sessions';

/** The marks' table; the host applies it with `rows: 'keep'`. */
export function regenerateMarksDeclaration(
  schema?: string,
): PostgresDeclaration;

export interface RegenerateMarksOptions {
  /** A host pool on the database the declaration was applied to. Never ended here. */
  readonly pool: pg.Pool;
  /** Default: `public`. */
  readonly schema?: string;
}

/** The marks over `options.pool`; the schema is checked (no DDL) before their first query, so building them needs no database. */
export function regenerateMarks(
  options: RegenerateMarksOptions,
): RegenerateMarks;

export interface SupersededTurn {
  /** eve's, as `turn.started` names it. */
  readonly turnId: string;
}

/** One row per session, upserted; nothing deletes it. */
export interface RegenerateMarks {
  mark(sessionId: string, superseded: SupersededTurn): Promise<void>;
  superseded(sessionId: string): Promise<SupersededTurn | undefined>;
}

/** Drops the marked exchange before a model call while it is in the history; otherwise runs `inner`, or eve's own compaction. */
export function regenerateCompaction(
  marks: RegenerateMarks,
  inner?: CompactionStrategy,
): CompactionStrategy;

export interface RegenerateOptions {
  readonly marks: RegenerateMarks;
  readonly mirror: Pick<SessionMirror, 'session' | 'read' | 'supersede'>;
  readonly conversation: ConversationId;
  /** Sends to the conversation's eve session as the caller: the channel's `from(address).send(message, { auth })`. */
  readonly send: (message: MessageContent) => Promise<Delivery>;
}

/** Marks the latest turn, supersedes it in the mirror and sends its message again; returns `send`'s delivery. */
export function regenerate(options: RegenerateOptions): Promise<Delivery>;

export class RegenerateRefusedError extends Error {
  readonly chatId: string;
  readonly detail:
    | { readonly reason: 'no-turn' }
    | { readonly reason: 'in-progress'; readonly turnId: string }
    | { readonly reason: 'superseded'; readonly turnId: string }
    | { readonly reason: 'no-message'; readonly turnId: string };
}
```

```ts
// agent/agent.ts
const marks = regenerateMarks({ pool });

export default defineAgent({
  model,
  experimental: {
    workflow: { world: 'world', retention: 'default' },
    compaction: regenerateCompaction(marks),
  },
});
```

`inner` absent means eve's own compaction (`below()`): a real state, not filler.

| Call                          | What happens underneath                                                                                                                                                                                                                                                                                                           |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `regenerateMarks(o)`          | no I/O; each call first checks `eve_regenerate_marks` against the declaration (once, again after a failure) and throws `SchemaDriftError` when it drifts                                                                                                                                                                          |
| `marks.mark(sessionId, turn)` | upserts the session's one row with the turn's id; a later mark replaces it                                                                                                                                                                                                                                                        |
| the strategy, per model call  | reads the session's mark; with one, drops from the marked turn's first person message (`kind: 'user'`, untyped `metadata['eve.turn']`) to the next person message of another turn, and returns the rest; when that turn is gone or nothing follows it, runs `inner(ctx, below)`, or `below()`                                     |
| `regenerate(o)`               | `mirror.session` for the latest turn; refuses no turn, an `inProgress` one, or the one the session's mark already names; `mirror.read` for the turn's person message (its text, and each file by the public URL eve recorded), refusing a turn without one; `marks.mark`; `mirror.supersede`; `send(message)` to the same session |

The mark is never taken or deleted: a retried model call drops the exchange again while it is in the history, and every call after it falls through, so a second regenerate of the same turn changes nothing. ADR 0007 and its updates.

### `@deepagents/eve/channel`

```ts
import type { UIMessageChunk } from 'ai';
import type { Channel } from 'eve/channels';
import type { AuthFn } from 'eve/channels/auth';
import type { Client, SessionEvent } from 'eve/client';
import type pg from 'pg';

import type { SessionMirror } from '@deepagents/eve/mirror';
import type { RegenerateMarks } from '@deepagents/eve/regenerate';
import type { Uploads } from '@deepagents/eve/uploads';

export interface DeepagentsChannelOptions {
  /** On the mirror's database: the per-session lock. The host does nothing before the first lock: the lock store makes its sequence in `schema` then, so the pool's role needs `CREATE` on the schema. Never ended here. */
  readonly pool: pg.Pool;
  /** Default: `public`. */
  readonly schema?: string;
  /** Called once, on the first request (again after it rejects), so `eve build` needs no database. */
  readonly mirror: () => Promise<SessionMirror>;
  /** The mirror principal's operator client, which eve's channel grants `allowAgentInfo`: `/info` reads model and subagents from `GET /eve/v1/info`. */
  readonly client: Client;
  readonly marks: RegenerateMarks;
  readonly auth: AuthFn | readonly AuthFn[];
  /** From `@deepagents/eve/uploads`: the upload routes, their `/info` capability and the reminder of a message's attached files. Without it the routes answer 404. */
  readonly uploads?: Uploads;
}

/** Its `receive` target carries nothing: the chat's owner is the sender's `auth`. */
export function deepagentsChannel(
  options: DeepagentsChannelOptions,
): Channel<undefined, Record<string, never>>;

/** One window of a session's events as the AI SDK UI message stream; it ends at the turn's pause or settle. */
export function toUIMessageStream(
  events: AsyncIterable<SessionEvent>,
  options: { readonly messageId: string },
): ReadableStream<UIMessageChunk<ChannelMessageMetadata>>;

/** eve settled a sent message without a turn, as when a cancel ends the turn it joined before the turn read it. */
export class DeliveryStartedNoTurnError extends Error {}

/** `receive` starts no chat for a send, and no retry can; `cause` is the mirror's refusal, absent when the sender owns no chat. */
export class ReceiveRefusedError extends Error {}

/** An answer to an approval of the turn that eve no longer waits for: it was answered, a message that joined the turn withdrew it, or the turn ended. */
export class StaleTurnError extends Error {
  readonly turnId: string;
}

/** A message id the conversation already sent with other content. */
export class MessageIdReusedError extends Error {
  readonly chatId: string;
  readonly messageId: string;
}
```

```ts
// agent/channels/deepagents.ts
export default deepagentsChannel({
  pool,
  mirror: () => SessionMirror.open({ pool, client }),
  client,
  marks: regenerateMarks({ pool }),
  auth: [jwtHmac(jwt)],
});
```

The sessions belong to their people, so the host's eve channel is `operatorChannel(operator)`: it admits the mirror's client, `operatorClient(operator, origin)`, with `sessionAccess`, and grants it `allowAgentInfo` for `/info`.

| Route (today's paths)                                                                 | What happens underneath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| every route but `/health`                                                             | eve's `routeAuth(request, auth)`; the caller's `principalId` is the conversation's `userId`; a refused caller gets `401 api/unauthenticated`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST /session/:sessionId`, new conversation                                          | owner check (`mirror.session`); `mirror.refuseDeleted`: a deleted chat id is a 404 and starts no session; `from(address).create({ auth })`; `mirror.register` with `describe().name`; a chat id the registry holds for another user is a 404, and the session at the caller's address is ended, also one an earlier call left there when its process died before it registered                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `POST /session/:sessionId`, `submit-message`                                          | under the session's lock: the archive mark (`mirror.session`); the message id in `mirror.message`: a known id answers `202` with its turn again and sends nothing, and with other content (a SHA-256 of its parts) is `409 zukhruf/session-message-id-reused`; while a turn runs at the tail of eve's stream, the lock is released and the message waits in the channel for the turn to pause or settle; else `mirror.admit`, `attachSession(sessionId).send(parts, { auth, idempotencyKey: message.id })`, `mirror.sent`, and `202` with our turn id once `delivery.consumed` names eve's (`mirror.consumed`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `POST /session/:sessionId`, `regenerate-message`                                      | under the session's lock, `regenerate({ marks, mirror, conversation, send })`; `RegenerateRefusedError` is `409 zukhruf/session-regenerate-refused`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `POST /session/:sessionId`, an assistant message of approvals                         | under the session's lock, `respond` with `approve` or `deny` for each `approval-responded` part; unless eve's stream holds each of them open for the turn the message names, `409 zukhruf/session-turn-stale` (`StaleTurnError`) and nothing runs, since eve would take a stale answer as a new message                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `GET /session/:sessionId`                                                             | `mirror.read(conversation)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `GET /session/:sessionId/stream`                                                      | from the last delivery eve admitted at or after the mirror's latest turn, else that turn's start, through `toUIMessageStream`; `404 zukhruf/session-stream-not-found` before any turn                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `GET /session/:sessionId/turn/:turnId`                                                | `mirror.turn`: `{ sessionId, turnId, status, error? }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `POST …/cancel`, `…/turn/:turnId/cancel`                                              | `cancel({ turnId?, auth })` on the registered session; a turn the mirror has not recorded yet is found on eve's stream; `204` once eve settles it, `202` with `location` after 10 s                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `GET /info`, `GET` and `HEAD /health`                                                 | `describe()` and the client's `GET /eve/v1/info` as `{ root, agents: [{ name, model: { provider, modelId }, tools, subagents }], capabilities }`, with today's seven capabilities (`history`, `chat`, `events`, `archive`, `unarchive`, `delete`, `title`); an external model's eve id `<provider>/<modelId>` is split, a gateway model is `gateway`, a dynamic model has no `model`; `{ ok: true }` without auth                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `POST /session/:sessionId`, archived conversation                                     | `409 zukhruf/session-archived`, read under the session's lock, for a message that waited for a running turn too: it is never sent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `GET /history?archived=`                                                              | `mirror.history(principalId, { archived, agentName: describe().name })`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `POST …/archive`                                                                      | under the session's lock, `mirror.archive`, then `cancel({ auth })`, so the running turn ends `interrupted`; `204`. A message waiting behind that turn is refused, never sent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `POST …/unarchive`                                                                    | `mirror.unarchive`: `200` with the history item                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `POST …/title`                                                                        | `mirror.rename`: `204`; an empty title is `400 zukhruf/session-title-empty`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `DELETE /session/:sessionId`                                                          | the owner check, then under the session's lock `end({ auth })`, which stops a running turn (`SessionNotActiveError` of an already ended session is ignored), then `mirror.delete`; `204`; each part is safe to repeat, so a DELETE cut short between them finishes on its retry; the chat id is refused from then on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `GET /events`                                                                         | SSE: `ready` once `mirror.subscribe` listens, then each of the caller's feed rows as an `OwnerEvent`; a heartbeat comment every 15 s; `cache-control: no-store`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `POST /session/:sessionId/uploads` (with `uploads`)                                   | the body limit (`413 api/payload-too-large`), the `x-upload-filename` header (`400`), the media type's essence among `uploads.mediaTypes` (`415 zukhruf/unsupported-media-type`); then the owner check, and for a new conversation `mirror.refuseDeleted`, `create` and `mirror.register` as a first message does, since the composer uploads before it sends; an archived conversation is `409 zukhruf/session-archived`; the file goes to `<directory>/<userId>/<chatId>/<uuid>.<ext>` in the sandbox of the eve session behind the conversation, through the host's `@deepagents/sandbox` environment: its `create` makes the session's sandbox unstarted when it has none, only after the owner check, and its `files` never start it; `201` with the receipt `{ path, name, mediaType, size, url }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `GET`, `HEAD /session/:sessionId/uploads/:fileId`                                     | the owner check (`404 zukhruf/session-not-found`), then the file through the environment's `files`, which never start or create the sandbox; `404 zukhruf/upload-not-found` for an id the store never writes, a missing file and a session with no sandbox; single byte ranges (`206`, `416`), `cache-control: private, max-age=31536000, immutable`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| a message with `metadata.uploads`                                                     | its receipts whose path is below the conversation's own directory are listed in one `<system-reminder>`, sent as eve's `context` with the message: the model reads it as a user message just before the message, and the mirror's read keeps the message without it and gives the user message back its `metadata.uploads`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `receive`: `to(channel, {}).send(message)` from a schedule's `run` or another channel | a new chat for the sender's `auth.principalId`, which on a schedule is eve's revalidated creator; a send without `auth`, or with eve's app identity (`principalType: 'runtime'`, which eve gives an authored schedule to send as), is refused with `ReceiveRefusedError`. The chat id is the v5 UUID of the principal and the send's `idempotencyKey` (random without a key), so a redelivered occurrence reaches the chat its first delivery started. `mirror.refuseDeleted` comes first: once the owner deleted the chat, a redelivery starts no session and is a `ReceiveRefusedError`. Then `from(address).send(message, options)`, then `mirror.register` with the agent name of the client's `GET /eve/v1/info` (the receive context has no `describe()`): on a schedule eve gives `create()` a random continuation token, so a create-first retry would start a second session. When the registration is refused for good (the chat was deleted meanwhile, the registry holds it for another session, or the agent's retention is not `"default"`), the operator's client ends the session and the send is a `ReceiveRefusedError`; any other failure passes through, and a retry under the same key reaches the same session. The chat is in `/history` once it is registered, untitled as a composer chat starts |

Every POST that sends (a message, an answer, a regenerate) first finishes the open send (`mirror.outgoing`), one whose process died or whose call failed, under the session's lock and that send's own key. A new message then goes after it. An answer goes to eve only while eve still waits for each approval it answers, as eve's stream says after that send, and is else `409 zukhruf/session-turn-stale`: a message that joins a paused turn withdraws the turn's open approvals while the turn keeps its id, but a repeat of the message whose turn asked for them withdraws nothing. A regenerate that found an open send sends nothing of its own and is `409 zukhruf/session-regenerate-refused`, because that message is now the latest question. When eve ended the open send without a turn, each of the three is `409 zukhruf/session-delivery-started-no-turn`. Read the session again after any of these.

A message id eve takes for no key (empty, or over 256 characters) is a `400`, before anything is stored.

`address` is the conversation, `JSON.stringify([userId, chatId])`. Every route but `/history` and `/events` checks that the mirror's root agent of the chat is this one (`describe().name`), so a chat another agent registered on a shared mirror schema is a 404. Every eve call comes after the mirror's owner check, because eve's route APIs skip membership (probe-owner). ADR 0008 and its updates.

### `@deepagents/eve/uploads`

```ts
import type { UIMessage } from 'ai';

import type { SandboxFilesEnvironment } from '@deepagents/sandbox';
import type { ConversationId } from '@deepagents/sessions';

export type UploadMediaType =
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp'
  | 'image/gif'
  | 'image/heic'
  | 'image/heif'
  | 'video/mp4'
  | 'video/quicktime'
  | 'audio/mpeg'
  | 'audio/mp4'
  | 'audio/wav';
export const UPLOAD_MEDIA_TYPES: readonly UploadMediaType[];
export function isUploadMediaType(
  mediaType: string,
): mediaType is UploadMediaType;

export interface UploadsOptions {
  /** The environment `DeepagentsSandbox` runs the sessions in: the eve session's id names a conversation's sandbox (ADR 0005). An upload creates the sandbox unstarted when the session has none; its `files` reach it without starting it. */
  readonly environment: SandboxFilesEnvironment;
  /** Absolute sandbox directory of `<userId>/<chatId>/<fileId>` files. */
  readonly directory: string;
  readonly maxBytes: number;
  /** Default: every type in `UPLOAD_MEDIA_TYPES`. */
  readonly mediaTypes?: readonly [UploadMediaType, ...UploadMediaType[]];
}

export interface StoredUpload {
  readonly data: Uint8Array<ArrayBuffer>;
  readonly mediaType: UploadMediaType;
}

export interface WrittenUpload {
  readonly fileId: string;
  /** Absolute sandbox path. */
  readonly path: string;
}

/** What the upload route answers; the composer sends it back under `message.metadata.uploads`. */
export interface UploadReceipt {
  readonly path: string;
  readonly name: string;
  readonly mediaType: UploadMediaType;
  readonly size: number;
  readonly url: string;
}

/** Where a conversation's uploads live: its chat's directory, in the sandbox of the eve session behind it. */
export interface UploadPlace {
  readonly conversation: ConversationId;
  readonly sessionId: string;
}

export interface Uploads {
  readonly mediaTypes: readonly UploadMediaType[];
  readonly maxBytes: number;
  write(place: UploadPlace, upload: StoredUpload): Promise<WrittenUpload>;
  read(place: UploadPlace, fileId: string): Promise<StoredUpload | undefined>;
  reminder(
    conversation: ConversationId,
    message: UIMessage,
  ): string | undefined;
}

/** Throws for a relative directory, no known media type or a `maxBytes` that is not a positive safe integer. */
export function uploads(options: UploadsOptions): Uploads;
```

```ts
// agent/channels/deepagents.ts
export default deepagentsChannel({
  // …the options above, and:
  uploads: uploads({
    environment: docker,
    directory: '/workspace/uploads',
    maxBytes: 20 * 1024 * 1024,
  }),
});
```

`docker` is the `@deepagents/sandbox` environment the host gives `DeepagentsSandbox.environment` in `agent/sandbox.ts`, built from the same options, so both reach the same sandbox. An upload or a read never starts the sandbox, so it never runs past eve's idle stop: the next turn that opens the sandbox finds the files. Apple `container` and microsandbox environments have no `files`, so `uploads` does not take them. The reminder tells the model to read images with eve's `read_file` tool. eve's own attachments (`uploadPolicy`, `fetchFile`, `.eve/attachments/`) carry the file parts of a message; the composer's uploads stay in our directory, because their receipt names the sandbox path before the message is sent. `publish_upload`, the old plugin's tool that adopts a file the agent wrote, is dropped on eve (owner ruling 2026-12-17): `/uploads` has no counterpart, the tool stays in the old engine's uploads plugin, which keeps working (no step 10, owner ruling 2026-12-17), and it comes back as `Uploads.publish` with an exported eve tool when a consumer names the need.

### `@deepagents/eve/team`

```ts
import type { ToolSet } from 'ai';
import type { DynamicModelContext, DynamicSentinel } from 'eve';
import type { Channel } from 'eve/channels';
import type { DynamicContext, defineDynamic } from 'eve/instructions';
import type { DynamicModelResult } from 'eve/models';
import type {
  SandboxEnvironment,
  SandboxSelector,
  SandboxSession,
} from 'eve/sandbox';
import type { DynamicSkillResult, SkillPackageDefinition } from 'eve/skills';
import type { DynamicToolResult, DynamicToolSet, ToolContext } from 'eve/tools';
import type pg from 'pg';

import type { ContextFragment } from '@deepagents/context';
import type { SessionMirror } from '@deepagents/eve/mirror';
import type { DeepagentsSandboxProfile } from '@deepagents/eve/sandbox';
import type { StoppableSandboxEnvironment } from '@deepagents/sandbox';
import type { AgentPath } from '@deepagents/sessions';
import type {
  MailboxStore,
  Spawning,
  Team,
  TeamControl,
} from '@deepagents/team';

/** What `ctx.to(teamChannel, target)` asks of a team child, at its address. */
export type TeamChannelTarget =
  | {
      readonly kind: 'spawn';
      readonly address: string;
      readonly parentSessionId: string;
      readonly taskName: string;
      readonly declarationName: string;
      readonly residentLimit: number;
    }
  | { readonly kind: 'followup'; readonly address: string }
  | { readonly kind: 'interrupt'; readonly address: string };

/** The six Codex verbs on eve, for one tool call: a child is a detached root session on `teamChannel`, lineage and status are the mirror's, mail is the team's mailbox, woken by NOTIFY. */
export function eveTeamControl(options: {
  /** On the mirror's database: the mailbox and each wait's `LISTEN` connection. Never ended here. */
  readonly pool: pg.Pool;
  readonly mirror: SessionMirror;
  readonly mailbox: MailboxStore<'postgres'>;
  readonly channel: Channel<undefined, TeamChannelTarget>;
  /** The calling tool's eve context: its session, its call and `ctx.to`. */
  readonly tool: ToolContext;
  /** Codex `max_concurrent_threads_per_session`, the root included. */
  readonly maxConcurrentThreads: number;
  /** Default: `public`. */
  readonly schema?: string;
}): TeamControl;

/** The channel a team child's session lives on: a spawn creates the session at the child's address, registers it (`mirror.registerChild`), then sends the task. */
export function teamChannel(options: {
  readonly mirror: () => Promise<SessionMirror>;
}): Channel<undefined, TeamChannelTarget>;

/** One session per path: `${treeId}${path}`. */
export function teamAddress(treeId: string, path: AgentPath): string;

/** One agent type of the team, as an old-engine agent declaration was. */
export interface TeamProfile {
  /** The agent type; a child's lineage keeps it as its `declarationName`. */
  readonly name: string;
  /** What `spawn_agent` tells an agent that may spawn this type. */
  readonly description?: string;
  /** What eve's dynamic `model` returns: a model, or a selection with its context window. */
  readonly model: DynamicModelResult;
  /** The system instructions, rendered as `fragmentInstructions` renders them, ahead of the team's guidance. */
  readonly instructions: readonly ContextFragment[];
  /** eve tools; eve's built-ins (`eve/tools/bash`) too, when the agent sets `defaultTools: false`. */
  readonly tools?: DynamicToolSet;
  readonly skills?: Readonly<Record<string, SkillPackageDefinition>>;
  /** The profiles this one may spawn. */
  readonly subagents?: readonly string[];
  /** Where its sessions live; a profile without one shares the root's. */
  readonly sandbox?: StoppableSandboxEnvironment;
}

/** The team's agent types as eve dynamics; names unique and trimmed, every subagent a known profile, checked here. */
export function teamProfiles<
  TOOLS extends ToolSet & Spawning['tools'],
>(options: {
  /** The team its agents collaborate in: its tools, guidance and multi-agent mode. */
  readonly team: Team<TOOLS>;
  readonly mirror: () => Promise<SessionMirror>;
  /** The profile of every root session, and of a session the mirror does not hold. */
  readonly root: TeamProfile;
  readonly profiles: readonly TeamProfile[];
}): {
  readonly team: Team<TOOLS>;
  readonly root: TeamProfile;
  get(name: string): TeamProfile;
  /** The session's profile, read once per session (`ctx.memo`) from the mirror's lineage. */
  resolve(
    ctx: Pick<DynamicModelContext, 'session' | 'memo'>,
  ): Promise<TeamProfile>;
  /** For `agent.ts`'s `model` field. */
  readonly model: DynamicSentinel<DynamicModelResult, DynamicModelContext>;
  /** For an `agent/instructions/` file: the profile's instructions, the team's guidance for the session's role and its multi-agent mode message, as one system message. */
  readonly instructions: ReturnType<typeof defineDynamic>;
  /** For an `agent/tools/` file: the profile's own tools. */
  readonly tools: DynamicSentinel<DynamicToolResult, DynamicContext>;
  /** For an `agent/skills/` file. */
  readonly skills: DynamicSentinel<DynamicSkillResult, DynamicContext>;
  /** Each profile's environment by name, for `DeepagentsSandbox.environment({ environments })`. */
  readonly environments: Readonly<Record<string, StoppableSandboxEnvironment>>;
  /** For `agent/sandbox.ts`: opens a session's sandbox with its profile. */
  sandbox(
    environment: SandboxEnvironment<DeepagentsSandboxProfile, SandboxSession>,
  ): SandboxSelector;
};

/** The team's tools as one eve dynamic, for an `agent/tools/` file; `spawn_agent` offers the session's own profile's subagents, and each call runs `eveTeamControl` as the agent of its session. */
export function teamTools<TOOLS extends ToolSet & Spawning['tools']>(options: {
  readonly channel: Channel<undefined, TeamChannelTarget>;
  readonly pool: pg.Pool;
  readonly mirror: () => Promise<SessionMirror>;
  readonly mailbox: () => Promise<MailboxStore<'postgres'>>;
  /** The team and its agent types: the tools are `profiles.team`'s. */
  readonly profiles: ReturnType<typeof teamProfiles<TOOLS>>;
  readonly schema?: string;
}): DynamicSentinel<DynamicToolResult, DynamicContext>;

/** The eve dynamic that hands an agent the queue-only mail that reached it before each model call, as one user message at that point of the history (Codex's pending input); mail that lands after the turn's last model call waits for the next turn, and an idle agent is never woken. */
export function teamInstructions(options: {
  readonly mirror: () => Promise<SessionMirror>;
  readonly mailbox: () => Promise<MailboxStore<'postgres'>>;
}): ReturnType<typeof defineDynamic>;
```

ADR 0009. eve 1.16.0 runs every detached session as the app's one agent (`create` and `send` take no agent), so a child's agent type is a profile chosen inside it (#8947): each dynamic of `teamProfiles` reads the session's lineage in the mirror once per session, where a spawn registered the child with its type before its first turn. A root session, and a session the mirror does not hold, gets the root profile; a child gets the profile its `declarationName` names. The type is never read from channel metadata, which belongs to the request that triggered a resolve. `profiles.instructions` renders the old engine's system prompt (2026-12-17, #9133): the profile's instructions, then `Team#guidance` for the session's role (`root` for a root session, `subagent` for a child, from the same lineage) and the team's `multiAgentModeMessage`, in one XML render, so `Team.codex({ multiAgentMode: 'proactive' })` reaches every agent. `teamProfiles` holds the `team`, and `teamTools` takes its tools from `profiles.team`, so the guidance names the tools the agents get. `teamInstructions` stays the mail drain. An app wires one file per dynamic, sets `defaultTools: false` and keeps no static instructions or tools a profile should not have, since a static one reaches every session:

```ts
// agent/agent.ts
export default defineAgent({ model: profiles.model, defaultTools: false });
// agent/instructions/profile.ts
export default profiles.instructions;
// agent/tools/profile.ts
export default profiles.tools;
// agent/tools/team.ts
export default teamTools({ channel, pool, mirror, mailbox, profiles });
// agent/sandbox.ts
export const environment = DeepagentsSandbox.environment({
  environments: profiles.environments,
});
export default defineSandbox(profiles.sandbox(environment));
```

A dynamic tool map re-offers eve's built-in tools: a profile with `tools: { bash }` (`eve/tools/bash`) gets `bash`, with eve's `eve__task_wait` and `eve__task_cancel` beside it, and one without gets none. What a profile cannot have on eve 1.16.0: its own hooks, build settings or extensions (app-wide), its model on `GET /info` (a dynamic model shows none), a choice in compaction's summary call, and skill files of its own (every profile's template holds the agent's).

### `@deepagents/eve/schedules`

```ts
import type { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';
import type { ScheduleProvider } from 'eve/schedules';
import type pg from 'pg';

/** `eve_schedules`, `eve_schedule_occurrences` and `eve_schedule_operations` in `public`; the host applies it. */
export function scheduleDeclaration(): PostgresDeclaration;

export interface PostgresScheduleProviderOptions {
  /** The host's pool; the provider never ends it. */
  readonly pool: pg.Pool;
}

/** The schedules over `options.pool`; the declaration is checked (no DDL) before the first operation. */
export function postgresScheduleProvider(
  options: PostgresScheduleProviderOptions,
): ScheduleProvider;

/** One tick of the schedule clock failed; the next tick runs as usual. Code `DEEPAGENTS_EVE_SCHEDULE_CLOCK_FAILED`. */
export class ScheduleClockWarning extends Error {}

/** An occurrence's delivery failed; the clock retries it, or drops it after its tenth attempt or at the first `ReceiveRefusedError`. Code `DEEPAGENTS_EVE_SCHEDULE_DELIVERY_FAILED`. */
export class ScheduleDeliveryWarning extends Error {}
```

ADR 0010 and its updates. A replica fires occurrences only after it served a schedule operation (`create`, `list`, `get`, …) since it started: eve 1.16.0 hands a custom provider its delivery target only inside an operation. After a full restart, occurrences wait for the next operation. The owner accepted this gap on 2026-12-17; it is not reported upstream. Every occurrence starts its own new session through our channel (C1): a `run` calls `to(deepagents, {}).send(message)` with the default export of `agent/channels/<name>.ts`, and the channel's `receive` starts a chat for the schedule's creator, as the `/channel` table says. An occurrence whose delivery fails is tried again, ten times in all; one whose `run` rejects with the channel's `ReceiveRefusedError` is dropped at once, with the same warning.

### `@deepagents/eve/instructions`

```ts
import type {
  DynamicContext,
  DynamicInstructionsResult,
  DynamicSentinel,
} from 'eve/instructions';

import type { ContextFragment } from '@deepagents/context';

/** A reminder's text, or a fragment rendered to XML as `reminder()` renders one. */
export type ReminderContent = string | ContextFragment;

export function fragmentInstructions(
  build: (
    ctx: DynamicContext,
  ) => readonly ContextFragment[] | Promise<readonly ContextFragment[]>,
): DynamicSentinel<DynamicInstructionsResult, DynamicContext>;

export function reminderInstructions(
  build: (
    ctx: DynamicContext,
  ) => readonly ReminderContent[] | Promise<readonly ReminderContent[]>,
): DynamicSentinel<DynamicInstructionsResult, DynamicContext>;
```

`fragmentInstructions` renders the fragments as the old engine's system prompt (`XmlRenderer`); eve sends it on every model call as its own system message after eve's, outside the history. `reminderInstructions` sends `<system-reminder>` texts as one user instruction that joins the history only when its content changes: ahead of the turn's input before the first model call, and at the current position mid-turn. eve takes one instruction per file, so the paper's single function is two. `when`/`once()` and `tool-output` reminders are not ported: `build` decides from `ctx.turn` and `ctx.view`. Skills need no adapter: eve's own skills serve.

### `@deepagents/providers`: no adapter

A subscription model plugs in through `model: defineDynamic((ctx) => …)` from `eve/models`, which may return a live AI SDK model (agent-config.md:159-185; a probe passed a `MockLanguageModelV4` once `modelContextWindowTokens` was set). The account per owner is chosen from `ctx.session.auth` inside that function.

## Errors

| Error                                | Thrown by                                 | When                                                                                                                                                                                                                                        | What the caller does                                                                                              |
| ------------------------------------ | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `WorldBootError`                     | `createHostWorld`, `world.start`          | a bad deployment id, an undersized pool, too few free connections, a banned world setting                                                                                                                                                   | fix the deployment's configuration; `detail` says which                                                           |
| `RetentionNotDefaultError`           | `SessionMirror`                           | a session or child whose run retention is not `"default"`                                                                                                                                                                                   | set `experimental.workflow.retention: 'default'` on that agent                                                    |
| `RegenerateRefusedError`             | `regenerate`, the channel                 | the conversation has no turn, its latest turn is still running, that turn holds no person's message, the last regenerate already superseded it (`superseded`), or the request first finished an open send; nothing was marked or superseded | the channel answers every refusal with `409 zukhruf/session-regenerate-refused`; `detail` says which              |
| `SandboxSessionGoneError`            | `DeepagentsSandbox.resume` (eve's class)  | the chat's sandbox no longer exists                                                                                                                                                                                                         | none: eve starts a fresh sandbox                                                                                  |
| `SandboxTemplateUnsupportedError`    | `DeepagentsSandbox.prepare` (`eve build`) | the agent has workspace files, skill files or a sandbox `prepare`, and an environment is no `SandboxTemplateEnvironment`; `backend` names its class                                                                                         | give that profile a Docker environment                                                                            |
| `SandboxTemplateNotProvisionedError` | `DeepagentsSandbox.start` (eve's class)   | the build's template is gone from the engine, or the build made none for the session's profile                                                                                                                                              | run `eve build` again against the engine the deployment uses                                                      |
| `StaleTurnError`                     | the channel                               | an answer to an approval eve no longer waits for: it was answered, a message that joined the turn withdrew it, or the turn ended                                                                                                            | `409 zukhruf/session-turn-stale`; no answer reached eve                                                           |
| `DeliveryStartedNoTurnError`         | the channel                               | eve settled a sent message without a turn (it ended the delivery unread, as when a cancel ends the turn it joined before the turn read it)                                                                                                  | `409 zukhruf/session-delivery-started-no-turn`                                                                    |
| `ReceiveRefusedError`                | the channel's `receive`                   | the sender owns no chat (no `auth`, or eve's app identity), the chat was deleted, the registry holds it for another session, or the agent's retention is not `"default"`; the session it reached is ended, except in ADR 0010's window      | send as a person, or drop the send: no retry can start that chat. `postgresScheduleProvider` drops the occurrence |
| `MessageIdReusedError`               | the channel                               | a message id the conversation already sent with other content; nothing is sent                                                                                                                                                              | the channel answers `409 zukhruf/session-message-id-reused`; send a new id                                        |
| `TypeError`                          | `fragmentInstructions`                    | `build` returned a `reminder()` or a message fragment                                                                                                                                                                                       | return a reminder's text from `reminderInstructions`; a message belongs to the conversation                       |
| the sessions errors                  | the channel                               | as in `@deepagents/sessions` (`ConversationNotFoundError`, …)                                                                                                                                                                               | as today: the session wire contract maps them to HTTP status (plan step 4a)                                       |

One class per next step: every world refusal is fixed the same way, in the deployment's configuration, so it is one class with a discriminated `detail` rather than the plan's `DeploymentIdError` and `ConnectionBudgetError`.

## Dependencies

```
@deepagents/eve (scope:engine)                @deepagents/agent (scope:engine, kept beside eve)
   ├─> eve 1.16.0 (exact), @workflow/world-postgres 5.6.3 (exact), pg
   ├─> @deepagents/team ──> @deepagents/sessions ──> @deepagents/context ──> @deepagents/sandbox
   ├─> @deepagents/sessions, @deepagents/context, @deepagents/sandbox
   ├─> @zukhruf/mutex (the mirror's leadership)
   └─x never @deepagents/agent, and @deepagents/agent never this package
```

- Peer: `ai`, as eve's peer range says (`^7.1.4`). The repo installs 7.1.8 since step 1.
- The direction is a check, not prose (ADR 0001).

## Decisions

| ADR                                                                                                                                        | Decision                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [0001](./docs/adr/0001-the-eve-host-is-a-new-engine-package-that-depends-on-the-gap-packages-and-never-on-the-old-engine.md)               | a new `scope:engine` package; it depends on the gap packages, never on `@deepagents/agent`; a lint rule says so                                                                   |
| [0002](./docs/adr/0002-the-package-is-named-deepagents-eve-while-migrating-and-becomes-deepagents-agent-when-the-old-engine-is-deleted.md) | `@deepagents/eve` is a working name; it becomes `@deepagents/agent` at step 10, with no alias. Update 2026-12-17: no rename; both engines stay                                    |
| [0003](./docs/adr/0003-eve-and-world-postgres-are-pinned-exactly-and-move-together.md)                                                     | exact pins of `eve` and `@workflow/world-postgres`, bumped in one commit, proven by a boot test                                                                                   |
| [0004](./docs/adr/0004-the-world-runs-on-a-host-pool-and-refuses-to-boot-on-a-setting-that-breaks-the-design.md)                           | the world on a host pool, the host's `world/` package, and the boot refusals                                                                                                      |
| [0005](./docs/adr/0005-one-eve-sandbox-provider-runs-sessions-in-a-deepagents-sandbox-environment.md)                                      | one eve sandbox provider over any `StoppableSandboxEnvironment`, named by the session id                                                                                          |
| [0006](./docs/adr/0006-the-mirror-is-the-source-of-history-and-status-events-and-refuses-retention-other-than-default.md)                  | the cursor mirror owns history, the registry and the feed; one elected leader; retention `"default"` enforced                                                                     |
| [0007](./docs/adr/0007-regenerate-is-a-compaction-strategy-that-drops-the-marked-exchange-in-the-same-session.md)                          | regenerate in place, as a compaction strategy over a mark that names the superseded turn                                                                                          |
| [0008](./docs/adr/0008-the-channel-serves-todays-http-contract-and-ui-message-stream-over-eve.md)                                          | a custom eve channel serves today's paths and UI-message SSE; our own stream translator                                                                                           |
| [0009](./docs/adr/0009-the-team-emulates-codex-behind-teamcontrol-and-closes-its-races-before-it-ships.md)                                 | option B: Codex emulation behind `TeamControl`; lineage before the first send, a wait that `LISTEN`s before the inbox read and holds a step (W1), the inbox written by the mirror |
| [0010](./docs/adr/0010-schedules-are-dynamic-schedules-on-a-postgres-provider-and-no-replica-runs-authored-schedules.md)                   | dynamic schedules on our Postgres provider, any replica; no authored schedules                                                                                                    |

## Open

The plan's risks R1-R10, tightened by this paper's reading of eve 1.16.0, and the questions this paper found. R1 and R2 are probed and ruled (2026-12-16): see the owner decisions in [the migration README](../../docs/research/eve-migration-2026-12/README.md#owner-decisions). R7 is green (step 5, 58ee466b). Step 6a (e4fffcc5) answered R9 and C2 (ADR 0010's updates), and the owner ruled C1 on 2026-12-17. S2, G1, I1 and U1 are closed as their rows say. R6 is closed (#8948). The others are open.

| #   | Question                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | The probe that settles it                                                                                                                                            | What each result decides                                                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | Can our channel translate eve's stream into `UIMessageChunk` with full fidelity (tool parts, approvals, `data-*` parts, elements)? eve's own translator (`hosts/runtime/ui-message-stream.js`) is not exported and refuses `regenerate-message`.                                                                                                                                                                                                                                                                                                                                                                                                                                            | Replay the probe-mirror NDJSON through a translator into `readUIMessageStream`; diff against the old engine's `UIMessage[]` for the same scripted turn.              | Full: ADR 0008 holds. A part that cannot be carried: the owner rules whether the UI drops it or the plan stops.                              |
| R2  | Can Meddit's existing chats continue on eve?                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | A scratch app imports one chat's `UIMessage[]` through `from(address).create({ auth, history })` (`ChannelCreateOptions.history`), then a follow-up turn.            | Probed lossy; ruled 2026-12-16: no backward compatibility, so step 9M carries no old chat (no import, no read path).                         |
| R3  | `experimental.compaction` and `experimental.workflow.retention` carry no compatibility promise.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Step 1's CI boots eve on every eve bump and runs the regenerate and retention tests (ADR 0003).                                                                      | A bump that breaks either fails CI; the bump waits.                                                                                          |
| R4  | Does eve accept a subpath (`@deepagents/eve/world`) or an absolute path as the world specifier? A relative path is refused (probe-setup, Refusal 2).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `eve build` with `world: '<pkg>/world'` in a scratch app.                                                                                                            | Yes: the hosts' `world/` packages go, and `/world` exports a default factory reading its options from env (ADR 0004 changes). No: they stay. |
| R5  | Which owner does the provider pass as `SandboxContext.userId`? `ctx.session.auth.initiator` is `SessionAuthContext \| null` (read in `context/keys.d.ts`), and `@deepagents/sandbox` keeps `userId` as the chat's owner, handed to its per-chat callbacks (`customCommands`, `volumes`, a host sandboxer's `policy`; sandbox ADR 0007, #8798).                                                                                                                                                                                                                                                                                                                                              | Log `ctx.session.auth` in a scratch provider's `start()` for a channel session, a schedule session and a spawned child.                                              | Always set: pass `initiator.principalId`. Sometimes null: a ruling on which owner a schedule session or a spawned child passes.              |
| R6  | Closed 2026-12-17 (#8948: c83de33d, 9294ee96): no, `buildImage` cannot run the authored `prepare`; `prepare` builds a template with `SandboxTemplateEnvironment.buildTemplate` (a prepared build sandbox committed to an image), one per environment or team profile, and `start` opens through `withTemplate`. A crashed builder frees its key, which it holds with a lease of @zukhruf/docker-lease (#9620, which replaced #9148).                                                                                                                                                                                                                                                        | `eve build` with a scratch provider over `@deepagents/sandbox/docker`. Tracked as #8948.                                                                             | Yes: ADR 0005's `prepare`. No: consumers with workspace or skill files wait, or seed through `ctx.populate` at start.                        |
| R7  | Do the team emulation's hooks and inbox hold across two processes, and do the races close?                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Step 5's red tests on two eve processes, one per race in ADR 0009, then green.                                                                                       | Green (58ee466b): option B stands.                                                                                                           |
| R8  | Can the mirror read `$retention` through the World API rather than the `workflow.workflow_runs` table?                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `world.runs.get(id)` in a scratch script.                                                                                                                            | Yes: the World API. No: a read of the table, pinned by ADR 0003's test.                                                                      |
| R9  | Closed 2026-12-17 (step 6a, e4fffcc5): yes. `EVE_SCHEDULES_DISABLED` gates only authored schedule tasks (`internal/nitro/routes/schedule-task.js`), and eve runs no clock for a custom provider, so dynamic schedules keep firing (ADR 0010 update). Does `EVE_SCHEDULES_DISABLED=1` (or `--no-schedules`) leave dynamic schedules on a custom provider firing?                                                                                                                                                                                                                                                                                                                             | A scratch app with our provider and the variable set on both of two processes; one occurrence fires once.                                                            | Yes: every replica sets it and runs the same (ADR 0010).                                                                                     |
| R10 | Dropped with step 9M (2026-12-17). Does the step 9M drain of the old engine end with zero parked approvals?                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Count Meddit's queued turns and parked approvals on a production snapshot.                                                                                           | Zero: cut over. Not zero: a drain step before cutover.                                                                                       |
| S2  | Closed 2026-12-16 (#8798, 7bbe9203): `SandboxEnvironment.resume(chat)` attaches to or starts a chat's sandbox and never creates it, rejecting with `SandboxNotFoundError` (sandbox ADR 0007). Found by this paper as a gap in `@deepagents/sandbox`.                                                                                                                                                                                                                                                                                                                                                                                                                                        | none: a design ruling for `@deepagents/sandbox` (e.g. an `attach(chat)` that rejects with `SandboxNotFoundError`), made in that package and its ADRs, before step 2. | The sandbox package gains the verb; ADR 0005's `resume` uses it.                                                                             |
| M1  | The mirror follows every open session from one leader. Sessions stay open 30 idle days by default. How many open sessions does one leader follow within the latency the feed needs?                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Step 3: N open sessions, one leader, the lag from a line's write to its feed row; the probe measured a no-op bounded read at 2.5-6 ms.                               | Within budget: one leader. Not: shard the sessions across leaders by a hash, a new ADR.                                                      |
| M2  | A channel's `committed(line)` handler is a push alternative to the cursor mirror. eve runs hooks at most once after an interruption (`guides/hooks.md:151,206`). Do channel event handlers share that rule?                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Kill an eve process mid-line with a `committed` handler that writes a row; count rows against the stream.                                                            | At most once: pull stays (ADR 0006). Exactly once by position: the owner may rule on push.                                                   |
| M3  | Can the mirror read in process with `eve/server`'s `sessions.attach(id)` instead of `eve/client` over HTTP?                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Resume `sessions.attach(id).stream` from a stored index in a scratch app and compare positions with the client's.                                                    | Same positions: the mirror drops `client`. Not: it keeps `client`.                                                                           |
| G1  | Closed 2026-12-17 (probed): yes, through each person's message's untyped `metadata['eve.turn']` (ADR 0007 update). Can the regenerate strategy find the marked turn's messages in `ctx.history` (`StoredHistoryMessage[]`)?                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Log `ctx.history` in a scratch strategy after a tool turn.                                                                                                           | Yes: ADR 0007 as written. No: the mark holds the user text, and the strategy drops the last exchange whose user text matches.                |
| C1  | Ruled 2026-12-17 by the owner: existing-conversation targets are dropped; on eve every occurrence starts its own new session through our channel. eve 1.16.0 wraps the schedule run's runtime so it can only start fresh sessions (`node_modules/eve/dist/src/channel/schedule.js`, `providers-retries-delivery.mdx:53`). `deepagentsChannel`'s `receive` hook is built (#8978, ADR 0010 update): a schedule's `to(deepagents, {}).send(...)` starts a chat for its creator. Today's schedules plugin can target an existing conversation (`plugins/schedules/index.ts:37`, `existing-conversation`).                                                                                       | A scratch schedule whose `run` sends into an existing session through our channel's `from(address)`.                                                                 | Not: existing-conversation schedules go (ADR 0010 update).                                                                                   |
| C2  | Closed 2026-12-17 (step 6a, e4fffcc5): the provider's own lease table (`eve_schedule_occurrences`, a 15 s lease a running delivery renews, `FOR UPDATE SKIP LOCKED`). Graphile Worker releases a dead worker's lock only after a fixed 4 h, and its task list is fixed at start (ADR 0010 update). What fires our provider's occurrences? eve's docs: "the management interface alone does not start a clock".                                                                                                                                                                                                                                                                              | Compare, on two processes: Graphile Worker jobs on the world's database and a Workflow run per schedule that sleeps until the next occurrence.                       | Our lease table fires once per occurrence across a process kill.                                                                             |
| I1  | Closed 2026-12-17 (probed, step 6b): partly yes. Fragments go as eve's own system message on every call, outside the history; a reminder joins the history only when its content changes, so an unchanged reminder does not join again; `when`/`once()` and `tool-output` reminders are not ported. Can `defineDynamic` instructions carry context fragments and reminders with the prompt-cache placement the context package keeps today?                                                                                                                                                                                                                                                 | `test/instructions.integration.test.ts` records the prompt eve sends.                                                                                                | Partly: `/instructions` is two dynamics, `fragmentInstructions` and `reminderInstructions`, with no new ADR.                                 |
| U1  | Closed 2026-12-17 (step 6, read in source): yes. The composer's receipts ride in `message.metadata.uploads`, which react-genai's `extractUploads` draws and sessions' `sessionText` reads, and eve keeps only a message's parts (`delivery.consumed`, projected at `mirror/projection.ts` `#consumed`), so the mirror's read loses them. `/uploads` and the channel's upload routes are built, and the mirror change is done (#8939, fec507bb): `mirror.sent` records `metadata.uploads` in `eve_mirror_messages.uploads`, and each read puts it back on the consumed message. Does the session read need `attachedUploads` metadata that eve's `uploadPolicy` and `fetchFile` do not keep? | Upload a file through eve's channel and read the mirror's projection.                                                                                                | Kept: no uploads adapter. Lost: an uploads mapping in `/channel`.                                                                            |
| X1  | Is `@deepagents/eve` public on npm from its first release, or private?                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | none: an owner ruling (lib-creator step 4). It is `"private": true` until the owner answers.                                                                         | Public: `npm:public` tag. Private: no npm release; it no longer takes the name `@deepagents/agent` (2026-12-17).                             |
| X2  | Does `@deepagents/compaction` offer an eve `CompactionStrategy` to pass as `inner`? It stays (owner decision 4), but its strategy shape is its own.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Read `@deepagents/compaction`'s exports against `CompactionStrategy` in step 4b.                                                                                     | Matches: consumers pass it. Not: a consumer passes eve's own `defaultCompaction` until compaction gains an eve strategy, in that package.    |

## The same concepts in other systems

| Here                       | eve 1.16.0                                                                              | The old engine (`@deepagents/agent`)                   | Codex (parity target)                  |
| -------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------- |
| `createHostWorld`          | `experimental.workflow.world` and world-postgres `createWorld`                          | `PostgresAgentStorage` with pg-boss                    | -                                      |
| `DeepagentsSandbox`        | `defineSandboxProvider`, `DockerSandbox`                                                | `conversation-sandboxes.ts`, `sandbox-idle-stop.ts`    | the exec sandbox per thread            |
| `SessionMirror`            | the session stream, `(sessionId, line, index)` keys                                     | the conversation-status projector over pg-boss         | `thread/read`, `thread/status/changed` |
| `regenerateCompaction`     | `experimental.compaction`, `below()`                                                    | `engine.rewind`                                        | -                                      |
| `deepagentsChannel`        | `defineChannel`, `from(address)`, `AuthFn`                                              | `plugins/http` (`session-routes.ts`, `turn-routes.ts`) | the app-server protocol                |
| `eveTeamControl`           | detached sessions on `teamChannel` through `ctx.to`; a `LISTEN`/`NOTIFY` wait in a step | `AgentControlPlane`                                    | the multi-agent tools, queue-only      |
| `postgresScheduleProvider` | `ScheduleProvider`, `defineDynamicSchedules`                                            | `plugins/schedules` on pg-boss                         | -                                      |

## Who uses what

| Consumer                               | Needs                                                                                           | Moves at plan step                                                 |
| -------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| zukhruf-simple demo                    | world, sandbox, mirror, channel, regenerate, uploads, an MCP connection                         | 7 (moved, e24fb19b)                                                |
| dynamic-subagents demo                 | world, sandbox, mirror, channel, team (profiles from parseAgentFile), regenerate                | 7 (moved, 54908ce8)                                                |
| group-chat demo                        | world, sandbox, mirror, channel, team (profiles), regenerate                                    | 7 (moved, dc2efad4)                                                |
| self-extending-agent-tree demo         | world, sandbox, mirror, channel, team (profiles), regenerate, a dynamic skill catalog           | 7 (moved, 63815deb)                                                |
| durable-turns demo                     | world, sandbox (a Docker environment per profile), mirror, channel, team (profiles), regenerate | 7 (moved, f81a50f6)                                                |
| research-bot demo                      | world, mirror, channel, team (profiles), regenerate                                             | 7 (moved, 2fd0b89f)                                                |
| schedules demo                         | world, mirror, channel, regenerate, schedules (eve's own just-bash sandbox)                     | 7 (moved, e7bc5dbe)                                                |
| whatsapp demo                          | world, instructions                                                                             | 7 (moved, 27b3ad39)                                                |
| devtool                                | mirror (history), eve OTel (traces), schedules                                                  | 8                                                                  |
| dynamic-subagents, finetuning, factory | world, channel; finetuning eve's MCP connections, no wrapper; factory uploads                   | 9                                                                  |
| Meddit                                 | world, sandbox, mirror, channel, regenerate, uploads, OTel; no import of old chats (R2 ruling)  | none: Meddit stays on the old engine (step 9M dropped, 2026-12-17) |

About 13 consumers need `/world` and `/channel`, past strike 3 by places.

## What changes for a caller

Before (an agent on the old engine):

```ts
import { defineAgent, defineStack } from '@deepagents/agent';
import { http } from '@deepagents/agent/http';
```

After (an eve app):

```ts
// agent/agent.ts, agent/sandbox.ts, agent/channels/deepagents.ts, world/index.ts
import { defineAgent } from 'eve';

import { deepagentsChannel } from '@deepagents/eve/channel';
import { DeepagentsSandbox } from '@deepagents/eve/sandbox';
import { createHostWorld } from '@deepagents/eve/world';
```

The HTTP paths, the JSON bodies and the UI-message stream are today's, with the differences listed under [Serve today's HTTP contract](#serve-todays-http-contract).
