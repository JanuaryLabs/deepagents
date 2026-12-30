# @deepagents/agent

Zukhruf provides a declaration API and a runtime for durable background agents,
built on `@deepagents/context` primitives (`agent()`, `ContextEngine`, fragments,
the stream subsystem) and the `AgentSandbox` of `@deepagents/sandbox`.

```ts
import {
  AgentRuntime,
  PgBossTurnQueue,
  defineAgent,
  defineStack,
} from '@deepagents/agent';
```

The public surface contains the pure declaration layer
(`defineAgent` / `defineInstructions` / `defineTool` / `defineSandbox`),
`AgentRuntime`, typed runtime plugins, the domain values, and the store/queue
ports and adapters. The optional Hono transport plugin is a separate
`@deepagents/agent/http` entry point.
Declarations have a types-only dependency on `@deepagents/context`.

`defineAgent()` accepts native AI SDK `reasoning`, `maxOutputTokens`,
`timeout`, `toolCallConcurrency`, `toolApproval`, and
`experimental_toolApprovalSecret` settings. The runtime forwards them to each
turn without adding defaults. If you configure a signing secret, reuse it
across workers and restarts that resume the same approval. A `toolApproval`
map overrides `needsApproval` for the listed tools; unlisted tools keep their
own rules. A callback controls every tool call, including tools added by the
runtime. The runtime stores approvals and resumes turns after a decision.

`defineAgent()` also accepts the AI SDK's `stopWhen`: one condition or an array
of conditions imported from `ai`. For example,
`[hasToolCall('notify'), isStepCount(6)]` stops after a step calls `notify` or
after six completed steps, whichever happens first. A step can execute several
tool calls before the condition is checked. The default is `isStepCount(200)`,
inherited from `agent()` in `@deepagents/context`.

Every tool declared on the agent or contributed by a plugin gets the turn's
`TurnContext` (`conversation: { chatId, userId }`, `treeId`, `streamId`,
`agentName`, `agentPath`) as its AI SDK tool context. A tool names the part it
reads as its `contextSchema`:

```ts
const patient = defineTool({
  description: "Read this question's patient",
  inputSchema: z.object({}),
  contextSchema: turnContextSchema.pick({ conversation: true }),
  execute: (_input, { context }) => readPatient(context.conversation),
});
```

A tool whose `contextSchema` needs a field the turn context does not have, or
types one differently, does not compile in `tools` or in a plugin's tools. The
same `TurnContext` is what a `providerOptions` function and a plugin's
`telemetry` get.

To give the model facts about one conversation, such as the patient a question
is about, put a `reminder` from `@deepagents/context` in `instructions`. Its
text can be an async function of the chat (`chat.id`, `chat.userId`), and
`once` writes it into the conversation's first user message, which the chain
stores:

```ts
instructions: [
  role('You answer clinical questions.'),
  reminder(
    async ({ chat }) =>
      chat ? patientCase(await profileAsOfQuestion(chat.id)) : '',
    { when: once('patient') },
  ),
],
```

Keep such facts out of `role()` fragments. Those render into the system prompt,
so text that differs from turn to turn changes the start of every request and
breaks the provider's prompt cache. A reminder adds text to a message, and the
earlier part of the prompt stays the same.

`defineAgent()` also takes AI SDK stream transforms in `transform`. They run on
every turn's model stream before the runtime's own (`smoothStream()`, or the
elements transform), and the chain stores what they emit. For example, a
transform can turn a tool's result into `source` parts, which reach the UI and
the stored message as `source-url` parts:

```ts
const labelSource = <TOOLS extends ToolSet>() =>
  new TransformStream<TextStreamPart<TOOLS>, TextStreamPart<TOOLS>>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      if (chunk.type === 'tool-result' && chunk.toolName === 'search') {
        controller.enqueue({
          type: 'source',
          sourceType: 'url',
          id: 'label-1',
          url: 'https://example.org/label',
          title: 'Drug label',
        });
      }
    },
  });

defineAgent({ /* … */ tools: { search }, transform: [labelSource] });
```

Write a transform generic over the tool set, as above: a turn adds the team,
sandbox and plugin tools to the declared ones.

A session has no title until it is renamed or titled, and `listHistory` gives
its preview, the first message cut at 60 characters. `title: { model }` on the
root declaration titles a session with that model: each turn of an untitled
session starts a title call beside the turn, from its first message, and the
turn never waits for it. The title is written only while the session has none,
so the first title wins and a rename made meanwhile is kept, and `GET /events`
announces it. A failed call writes nothing and emits a `SessionTitleWarning`;
the next turn tries again. Stop leaves a title call running; disposing the
runtime host aborts it. A sub-agent's chat is never titled. Pick a small, fast
model.

If the provider interrupts a response, the runtime retains partial output
and marks the turn `failed` without automatically retrying it. Compaction
keeps the input token and prompt cache measurements from the last successful
step.

If a response ends midway through a tool's arguments, chat persistence records
that call as `output-error` with the message
`Tool input ended before the call was complete.` The incomplete call does not
execute or leave the conversation waiting for client input, so the next queued
user turn can proceed.

The `AgentHost` returned by `AgentRuntime.initialize()` exposes enqueue, host
mailbox delivery, observation, approval, denial, worker lifecycle,
model-facing collaboration for declared subagents, and session deletion and
archiving (`deleteSession`, `archiveSession`, `unarchiveSession`, and
`listHistory(userId, { archived })`), and renaming (`setSessionTitle`). Its control plane, executor,
status projector, mailbox coordinator,
and injected collaboration-tool implementations are internal wiring. See
[`src/DESIGN.md`](./src/DESIGN.md) for the decided semantics,
[`TODO.md`](./src/TODO.md) for the convergence plan, and
[`BUGS.md`](./src/BUGS.md) for known residue.

Compose infrastructure in a reusable `defineStack(async (resources) => ...)`
recipe returning `{ storage, clock }`, plus any plugin `bindings` or host options.
`clock` is the time the runtime reads to age a chat's prompt cache for
compaction: a host gives `globalThis`, a test its own clock, such as
`createClock()` of `@sinonjs/fake-timers`.
`storage` is an `AgentStorage`: the context store, stream manager, turn queue
and mailbox store on one database, the wakes of the sandbox idle stop on their
own queue beside the turn queue, one queue per settle follow-up (the idle
stop's arm and each plugin's `conversationAvailable`, recorded before the turn
queue releases a settled turn), and `admit(tree, work)`, which runs `work`
with every part of `AdmissionScope` bound to one unit under a per-tree lock. A
stack only builds the storage: `AgentRuntime.initialize()` calls the storage's
`initialize()` before the plugins start. That call makes the tables of every
store fit and keeps their rows, and creates the queues that are missing. Every
verb of the storage's `queue` and `sandboxIdleWakes`, `admit` and `settleQueue`
wait for that start, so a first call of one starts a storage that nobody
initialized, but `bind`, which only the queues of `PostgresAgentStorage` have,
needs a started storage: `queue.bind` throws `TurnQueueNotInitializedError` on a
cold one. The `boss` of an embedded storage does not wait: a stack that uses
it itself awaits `storage.initialize()` first, and the runtime's call then does
nothing. On PostgreSQL, `new PostgresAgentStorage({ database, pool, boss })`
takes the host's `PostgresDatabase` of `@zukhruf/database`, whose `schema`
holds the tables, and keeps the turn queue on PgBoss. `pool` is the pool of
that database, for the LISTEN connection that wakes stream readers; give either
`pool` or your own `changeSource`, never both. The start asks `pool` one query,
so with a pool of one connection that a stream watch already holds, the start
waits for that connection: await `storage.initialize()` before the first watch.
`initialize()` rejects with
`AgentStorageDatabaseMismatchError`, and makes nothing, when PgBoss or `pool`
reaches another database: `part` is `'boss'` or `'pool'`, `partDatabase` is the
database that it reaches, and `database` is the storage's. The storage cannot
check your own `changeSource`, which must hear that database, or no stream
reader wakes. An admission is one transaction under a per-tree advisory lock.
The storage borrows the database, the pool and PgBoss; register it with
`resources.use()` so the host closes the stream change source it built.
For one process, `new EmbeddedAgentStorage({ directory })` keeps the stores in
`<directory>/zukhruf.sqlite` and pg-boss on PGlite in `<directory>/zukhruf.queue`,
and closes both. It holds the directory from its constructor until it is
disposed, and the constructor throws `EmbeddedAgentStorageInUseError` while
another storage holds it. Its admissions run one at a time in one SQLite `BEGIN
IMMEDIATE` transaction; a turn pushed inside one is an outbox row of that
transaction, which a relay pushes to pg-boss after the commit, and
`initialize()` pushes the rows a killed process left. Work inside `admit` uses its scope: a
call to the storage itself there rejects with `AdmissionScopeError`. The
callback receives JavaScript's native `AsyncDisposableStack`: use
`resources.use()` for disposable adapters and `resources.adopt()` for adapters
exposing a cleanup method. Backend choices stay explicit.

```ts
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';

import { PostgresAgentStorage, defineStack } from '@deepagents/agent';
import { Team } from '@deepagents/team';

const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
  schema: 'public',
});

const stack = defineStack(async (resources) => ({
  storage: resources.use(new PostgresAgentStorage({ database, pool, boss })),
  clock: globalThis,
  multiAgent: Team.codex({ maxConcurrentThreads: 4 }),
}));
```

No deploy step is needed. When the host's role may not make tables, a deploy
step with a role that may builds the same storage, with a started PgBoss, awaits
`storage.initialize()` and disposes it. The host then builds its
`PostgresDatabase` with `migrate: false`: `initialize()` only checks the tables,
and rejects with `SchemaDriftError` of `@zukhruf/schema-drift` when one is
missing or stale.

A PostgreSQL schema that an older release of `@deepagents/agent` made needs no
data step. An embedded directory can need one. A `zukhruf.sqlite` that a release
up to 7.125.3 made has one owner for all its tables in its ledger,
`zukhruf_schema_drift`, and each store now has its own name there, so
`initialize()` rejects with "belongs to another declaration" and writes nothing.
Stop the host, run this once on `<directory>/zukhruf.sqlite`, then start the
host. It changes only the ledger, and every table keeps its rows. A file with no
such ledger needs no step:

```sql
UPDATE zukhruf_schema_drift SET owner = CASE
  WHEN name IN ('streams', 'stream_chunks') OR name LIKE 'idx_streams_%' THEN '@deepagents/context/stream'
  WHEN name LIKE 'zukhruf_mailbox_%' THEN '@deepagents/agent/mailbox'
  WHEN name = 'zukhruf_deleted_conversations' THEN '@deepagents/agent/deleted-conversations'
  WHEN name LIKE 'zukhruf_admitted_messages%' THEN '@deepagents/agent/admitted-messages'
  WHEN name = 'zukhruf_sandbox_uses' THEN '@deepagents/agent/sandbox-uses'
  WHEN name LIKE 'zukhruf_%_outbox%' THEN '@deepagents/agent/turn-outbox'
  ELSE '@deepagents/context/store' END
WHERE owner = '@deepagents/agent/embedded-agent-storage';
```

A damaged `<directory>/zukhruf.queue` makes `initialize()` reject with PGlite's
own error, such as `PGlite failed to initialize properly`, and disposing the
storage still resolves and frees its lock. The storage does not repair it: stop
the host, move that folder away and start again. That keeps the chats, in
`zukhruf.sqlite`, and delivers once each turn that the outbox there still holds.
It loses what pg-boss held: the turns, settle intents and wakes that had left the
outbox, and every scheduled task of the directory. A turn that pg-boss held keeps
its state `queued` or `running` in `zukhruf.sqlite`: `AgentRuntime.work()` fails
a `queued` one when it starts, but only once that turn is older than the
retention of the turn queue, 14 days by default, and nothing ends a `running`
one, so the user cancels the turn by its id and sends the message again as a new
one.

`multiAgent` takes a `Team` from [`@deepagents/team`](../team/README.md), the
collaboration tools and guidance every agent of the tree gets; omitted, it is
`Team.codex()`, all six tools. The mailbox store, the communication types and
`AgentThreadLimitError` come from `@deepagents/team` too.

Multi-agent mode: every turn of the root and of each subagent ends its system
prompt with Codex's `<multi_agent_mode>` message, apart from the guidance, so a
`guidance` rewrite never removes it. `multiAgentMode: 'explicitRequestOnly'`
(the default) spawns only when the user, AGENTS.md or a skill asks for it;
`'proactive'` delegates whenever parallel work could save time or improve
quality.

```ts
multiAgent: Team.codex({ multiAgentMode: 'proactive' }),
```

Direct messaging: a team without `DirectMessaging` has no `send_message` or
`followup_task`, and its guidance does not mention them. Agents still spawn,
wait, and get each child's final answer, as with Codex's
`disable_direct_message`.

```ts
multiAgent: new Team(new Spawning()).with(new Supervision()).with(new Waiting()),
```

```ts
import declaration from './agent.ts';
import stack from './stack.ts';

const runtime = new AgentRuntime(declaration);
await using host = await runtime.initialize(stack);
await using worker = await host.work();
```

Importing the recipe or constructing the runtime opens nothing.
`runtime.initialize(stack)` opens and validates one stack, then returns the
ready host without starting workers. `info`, `plugin()`, `observe()`, and HTTP
plugin projection are available on that host. Host disposal waits for startup,
drains active queue and plugin workers, closes plugins, then releases the
registered adapters in reverse order. Startup failures roll back resources.
Stopping a worker alone keeps its host and adapters available.

Every host initializes from a `defineStack` recipe. A recipe can return shared
adapters without registering them with `resources`; those adapters remain
caller-owned. Host and worker disposal always wait for active work. Only
registered adapters are released by host disposal.

An agent's `sandbox` is `defineSandbox(environment, options)`, where
`environment` is a `@deepagents/sandbox` environment that gives each
chat its own sandbox (see
[one-off and chat sandboxes](https://januarylabs.github.io/deepagents/docs/sandbox/sandbox#one-off-and-chat-sandboxes)).
An environment that can stop its sandboxes (Docker, Apple container,
microsandbox) requires `idleTimeoutMs`: the runtime stops a chat's sandbox,
keeping its files, once the chat has been idle that many milliseconds, and the
next turn starts it again. `0` stops it as soon as the chat is idle and `false`
never stops it while the chat is idle; there is no default. Archiving a session
stops its sandboxes at once, whatever their `idleTimeoutMs`. The virtual and
Daytona environments take no `idleTimeoutMs`.

```ts
import { defineSandbox } from '@deepagents/agent';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

const sandbox = defineSandbox(
  new DockerSandboxEnvironment({ namespace: 'analytics', image: 'node:lts' }),
  { idleTimeoutMs: 10 * 60_000 },
);
```

A chat waiting on an approval is not idle, so its sandbox keeps running, and
each sub-agent's sandbox stops on its own declaration's idle time. See the
sandbox idle stop in [`src/DESIGN.md`](./src/DESIGN.md).

The host lazily acquires one sandbox handle per agent declaration and
conversation from the agent's `sandbox` declaration. Later turns and plugins
borrow the same handle; they must leave disposal to the host. A failed
acquisition is retried on the next request. Host disposal closes the held
handles after its workers stop; closing a handle never stops or removes the
chat's sandbox.

`host.deleteSession(conversation)` deletes a session and every sub-agent chat
under it: it stops their turns, waiting at most 10 s for a running one, removes
each sandbox through its environment's `delete`, then their mail, streams and
chats, and refuses the session's id from then on, for every user. Data the
host keeps per conversation (a volume, an object-storage prefix) is the host's
to remove: the stack's `conversationDataCleanup` gets every deleted
conversation once their sandboxes are gone, and its rejection aborts the
delete, which a second call finishes.
`host.archiveSession(conversation)` hides a session from `listHistory`,
refuses its new turns, scheduled ones included, interrupts its turns as Stop
does and stops its sandboxes; `host.unarchiveSession(conversation)` brings it
back and runs nothing. `host.setSessionTitle(conversation, title)` renames a session
with the trimmed title, and rejects an empty one with `EmptySessionTitleError`
(from `@deepagents/sessions`).
See session delete and archive in
[`src/DESIGN.md`](./src/DESIGN.md).

```ts
const stack = defineStack(async (resources) => ({
  storage: resources.use(new PostgresAgentStorage({ database, pool, boss })),
  clock: globalThis,
  conversationDataCleanup: async (conversations) => {
    for (const { chatId } of conversations) await removeChatVolume(chatId);
  },
}));
```

Zukhruf discovers immediate `skills/<name>/SKILL.md` children from each
configured sandbox once per conversation. It persists only the ordered catalog
(`name`, `description`, and model-visible `path`) in chat metadata so later turns
and process restarts reconstruct the same prompt fragment without rediscovery.
Skill bodies, scripts, references, and assets remain in the sandbox. Providers
may preinstall or mount them, or opt into the existing `uploadDirectory` support
when creating the sandbox.

`http(runtime, ...projections)` returns the HTTP session protocol for a host to
mount at its chosen path: create or continue sessions with idempotent `POST`
calls, receive the durable `turnId`, check or cancel a specific turn, cancel the
active session turn, stream durable UI-message output, and read runtime info
plus health checks. `DELETE /session/:sessionId` deletes a session (204),
`POST /session/:sessionId/archive` archives it (204), and
`POST /session/:sessionId/unarchive` answers 200 with its history item, and
`POST /session/:sessionId/title` with `{ "title": "..." }` renames it (204).
Stop (`POST /session/:sessionId/cancel`), a turn's cancel
(`POST /session/:sessionId/turn/:turnId/cancel`) and archive interrupt a turn
as Codex does: a question with nothing running or queued ahead of it is kept,
followed by the `<turn_aborted>` marker, even when it had not started; a turn
queued behind another is dropped, its text left to the client that sent it;
a running turn keeps its question and partial answer, then the marker. A
cancel waits up to 10 s for the turn to exit: it answers 204 when the turn
exited, or 202 Accepted with `{ sessionId, turnId }` and
`Location: <mount>/session/:sessionId` when it still runs, and the session's
status goes idle once it exits. Archive waits as long for all of its turns;
it parks nothing.
`GET /session/:sessionId` reads the session as Codex's `thread/read` does:
`{ sessionId, messages, turns, status, archivedAt? }`, which in process is
`runtime.observe(conversation).read()`. `messages` is the chain without the
user messages written for the model only, which are tagged when they are
written with `metadata.zukhruf.contentKind`, as Codex names them:
`generic.turn_aborted` (the `<turn_aborted>` marker after an interrupted
turn), `skills.selected_skill_instructions` (a `$skill` the message mentions)
and `multi_agent.inter_agent_message` (mail from another agent); context's
synthetic reminders are left out too. `turns` is
`[{ turnId, status, messageIds, error? }]`, where `status` is `completed`,
`interrupted` (a cancelled turn, by Stop or archive), `failed` (with the
stream's `error`) or `inProgress`, and `messageIds` lists the turn's messages
in `messages`, so a client draws an interrupted turn as a notice after its last
message. A mailbox wake that wrote nothing has an empty `messageIds`.
A user's question that is not stored yet, queued with nothing ahead
of it or held by a worker before it records the input, is listed from the
queued turn as its question under an `inProgress` turn, with the id the chain
stores it under; nothing is written to the chain at enqueue. A question queued
behind another turn is not listed. `status`
is the session's `ConversationStatus` and `archivedAt` is set while it is
archived. The raw chain, model-only messages included, stays
`observe(conversation).engine.getMessages()`.
`GET /history` lists the sessions that are not archived, and
`GET /history?archived=true` the archived ones. Each item's `preview` is the session's first user message as one line, without the markers of
its attached uploads and cut at 60 graphemes, stored when the message is admitted, so a session is
listed before any worker runs. `GET /events` tells the owner
of each session and sub-agent chat that was deleted, archived or unarchived
with `{ type: 'change', resource: 'conversation', id, lifecycle }`, where
`lifecycle` is `deleted`, `archived` or `unarchived`, and of each rename of a
session, one to the same title included, with
`{ type: 'change', resource: 'conversation', id, title }`. `GET /info` advertises the built-in
capabilities under the host's mount: `history`, `chat`, `events`, and the
session actions `archive`, `unarchive`, `delete` and `title`, whose `href` is
the session collection (`POST {href}/:id/archive`, `POST {href}/:id/unarchive`,
`DELETE {href}/:id`, `POST {href}/:id/title`). A runtime plugin's
`initialize(host)` returns its typed transport-neutral running phase, which
`host.plugin(definition)` returns. Transport packages bind those exact running
phases explicitly: `projectHttp(definition, project)` produces HTTP-owned
`publicRoutes`, `authenticatedRoutes`, and discovery entries, while a future
gRPC package can project the same running phase into
services and streaming without changing core. The HTTP transport plugin rejects
relative paths and duplicate capability names, the seven built-in names
included.
Runtime refusals keep their meaning over HTTP, and no answer names another user
or session: a session the caller does not own answers 404
`zukhruf/session-not-found` (so does a deleted session's id, for good, even to
a `POST` that would start it again), a turn the session never issued (including a
regenerate of a message that never ran) answers 404
`zukhruf/session-turn-not-found`, an approval continuation for a turn the
session has moved past answers 409 `zukhruf/session-turn-stale`, and a
sub-agent turn whose tree has no free agent slot answers 429
`zukhruf/agent-thread-limit`, a turn or an archive of an archived session
answers 409 `zukhruf/session-archived`, an unarchive of a session that is
not archived answers 409 `zukhruf/session-not-archived`, and a title that is
empty once trimmed answers 400 `zukhruf/session-title-empty`. Hosts that call the
runtime directly catch the same refusals as `StaleTurnError` from the main entry,
`AgentThreadLimitError` from [`@deepagents/team`](../team/README.md), and `ConversationNotFoundError`,
`TurnNotFoundError`, `ConversationArchivedError`,
`ConversationNotArchivedError` and `EmptySessionTitleError` from
[`@deepagents/sessions`](../sessions/README.md).
A turn `POST` is checked before any write, so a refused turn starts no session:
its message must be an AI SDK `UIMessage` (`safeValidateUIMessages`) from the
user or the assistant, and no string in the body may hold U+0000 or a lone
UTF-16 surrogate, which Postgres cannot store in the jsonb that keeps the turn.
Each answers 400 `api/validation-failed`. The plugin accepts any other text. A
host that refuses more, such as the invisible Unicode tag characters U+E0000 to
U+E007F that can hide a prompt injection, does it in its own Hono middleware on
the mount, before `http()` answers, as the OpenAI Agents SDK input guardrails,
LangChain middleware and Mastra input processors leave such checks to the
application. Hono caches the parsed body, so the middleware's `c.req.json()`
and the plugin read the same JSON.
Plugins may also contribute one AI SDK telemetry integration per turn through
`telemetry(context)`; the runtime applies every contribution with the agent's
declaration-local telemetry policy.

The `schedules` runtime plugin owns durable task and run persistence,
recurrence, workers, management, and execution into either new or existing
conversations. It accepts five-field cron expressions or RRULE recurrences with
IANA timezones. Its optional `scheduleFiles` source makes top-level
`agent/schedules/*.md` files a startup source of truth. A file contains strict
YAML frontmatter and uses its Markdown body as the prompt:

```md
---
name: Monday report
cron: '0 9 * * 1'
timezone: Asia/Amman
---

Prepare the weekly engineering report.
```

```ts
const scheduled = schedules({
  queue: 'scheduled-tasks',
  reconciliationIntervalMs: 5_000,
  sources: [
    scheduleFiles({
      directory: new URL('./agent/schedules/', import.meta.url),
      ownerId,
    }),
  ],
});

const root = defineAgent({
  // model, sandbox, instructions, ...
  plugins: [scheduled],
});

const stack = defineStack(async () => ({
  storage,
  clock: globalThis,
  bindings: [
    schedulesCapabilities.boss.bind(boss),
    schedulesCapabilities.database.bind(database),
  ],
}));
const runtime = new AgentRuntime(root);
await using host = await runtime.initialize(stack);

const scheduleControl = host.plugin(scheduled);
await using worker = await host.work();
```

`database` is the `PostgresDatabase` that `boss` runs on, with the schema
`public`; another schema is a `RangeError`. For an `EmbeddedAgentStorage`, bind
its `boss` and its `queueDatabase`. The plugin makes its tables when the runtime
starts and keeps their rows. With `migrate: false` it only checks them, and
rejects with `SchemaDriftError` when one is missing or stale. For such a host, a
deploy step makes the tables and the queue: it builds
`new ScheduledTasks({ ..., queue, boss, database })` with the host's `queue`, a
started `boss` and a `database` without `migrate: false`, and awaits
`initialize()`. `boss` must be a `PgBoss` on the database of `database`: nothing
checks it yet, and with two databases a schedule is refused, or stored and never
run.

Synchronization creates or updates present declarations, resumes present tasks
that were paused by an earlier synchronization, and pauses removed files while
preserving their run history. An explicitly archived task is never restored by
the filesystem.

The optional `@deepagents/agent/uploads` plugin stores
composer uploads (PNG, JPEG, WebP, GIF, HEIC/HEIF, MP4, QuickTime, MP3, M4A,
WAV) in the conversation sandbox under a host-selected absolute directory.
Pass `mediaTypes` to accept only the kinds your model reads, for example
`uploads({ directory, mediaTypes: ['image/jpeg', 'image/png'] })`: discovery
advertises that list, any other upload answers 415, and the reminder speaks
only of those kinds.
Compose `@deepagents/agent/uploads/http` with
`http(runtime, ...)` when the browser should upload bytes: the `GET` route
serves them with byte ranges so media elements can seek, discovery advertises
the accepted `mediaTypes` and the `maxBytes` the host chose, so a composer can
refuse an oversize file before it uploads, and the model receives a turn-local reminder with
the sandbox paths to read. Every agent in the tree also gets a
`publish_upload` tool that adopts a file it produced below the session's
uploads directory and returns the link the user can open; pass `publicUrl`
(the absolute mount of `http()`) so that link is absolute. An archived session
is read-only: `POST /session/:sessionId/uploads` answers 409
`zukhruf/session-archived`, while a file uploaded before the archive still
reads. Both routes answer 404 for a deleted session.

The optional `@deepagents/agent/mcp` plugin contributes tools
from an AI SDK `MCPClient`. Provide `mcp({ name, connect })`; Zukhruf connects
once during host initialization, snapshots the server's current tool catalog,
and closes the client when that host is disposed. The model sees each tool as
`mcp__<name>__<tool>`, named as Codex names MCP tools: characters outside
`[A-Za-z0-9_]` become `_`, and a name over 128 characters, or one that two tools
sanitize to, gets a 12-hex sha1 suffix. Calls still reach the server under the
tool's own name, so two servers that both expose `search` run side by side.

Codex's MCP timeouts apply per server. `connectTimeoutMs` (default 30000)
bounds connecting and, separately, listing the tools; a server that misses it
fails host initialization with `required MCP servers failed to initialize:
<name>: MCP client startup timed out after 30s`. `connect` receives
`{ signal }`, which aborts at that deadline: pass it to `createMCPClient` as
`initializationOptions.signal` so the handshake stops too. `toolTimeoutMs`
(default 300000) bounds each call; a call that outlasts it returns an
error-flagged result, `timed out awaiting tools/call after 300s`, which the
model reads while the turn goes on. Cancelling the turn still aborts a pending
call at once.

The optional `@deepagents/agent/opentelemetry` plugin sends
each turn's AI SDK OpenTelemetry spans to the tracer provider the host passes,
so the host picks the resource, the span processors and the exporter.
It needs `@opentelemetry/api` `^1.10.0`, an optional peer that no other entry of
the package imports.
`fileTelemetry()` of `@deepagents/devtool/traces` is this plugin on a provider
that appends Halo JSONL. Every span carries the turn's
agent name, session id, user id, stream id and agent path, token usage, the
call's recording policy (`deepagents.record.inputs`,
`deepagents.record.outputs`), and `deepagents.span.status: 'cancelled'` when the
turn was aborted. A text generation's operation span (`deepagents.span.type:
'operation'`) also says how it ended, with no content, even under
`content: 'never'`: `deepagents.has_text` is whether its final text is
non-blank, and `deepagents.stopped_by` is the AI SDK's `stoppedBy` when it
reports one (`'model'`, or `'stop-condition'` at a step limit).

```ts
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';

import { openTelemetry } from '@deepagents/agent/opentelemetry';

const tracerProvider = new TracerProvider({
  spanProcessors: [
    new BatchSpanProcessor({ exporter: new OTLPTraceExporter() }),
  ],
});
const declaration = defineAgent({
  ...agent,
  plugins: [
    openTelemetry({ tracerProvider, content: 'never', errorMessages: 'omit' }),
  ],
});
// At exit. The plugin never flushes or shuts down a provider it does not own.
await tracerProvider.shutdown();
```

| Option           | Values                            | Effect                                                                                                                                                                                                                                                                                 |
| ---------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tracerProvider` | an OpenTelemetry `TracerProvider` | Where the spans go. The host owns its lifecycle.                                                                                                                                                                                                                                       |
| `tracerName`     | string                            | Instrumentation scope. Default `@deepagents/agent/opentelemetry`.                                                                                                                                                                                                                      |
| `content`        | `'per-call'` (default), `'never'` | `'never'` leaves prompts, messages, tool inputs and outputs, and answers off these spans; the agent's other integrations still receive them. The AI SDK filters every integration's events by the call-level `recordInputs`/`recordOutputs`, and `@ai-sdk/otel` has no record options. |
| `errorMessages`  | `'keep'` (default), `'omit'`      | `'omit'` keeps the error status and `exception.type` and drops the message and stack, which can echo the values a provider or tool failed on.                                                                                                                                          |

A turn runs in a pg-boss worker, not in the request that enqueued it, so its
spans start a trace of their own unless the job carries the request's trace
context. pg-boss carries it when the host builds its `PgBoss` with
`openTelemetry.propagateContext`: `send` stores the active context on the job,
and the worker processes the job under a `CONSUMER` span whose parent is that
context, which the plugin's spans then sit under. Every queue the host runs
(turns, mailbox, approvals, wake-ups, settlement) goes through that `PgBoss`.

```ts
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { PgBoss } from 'pg-boss';

const boss = new PgBoss({
  connectionString,
  openTelemetry: {
    propagateContext: true,
    // Stores the trace id only; the default global propagator also stores W3C Baggage.
    propagator: new W3CTraceContextPropagator(),
    tracerProvider,
  },
});
```

The trace then reads: the request's `SERVER` span → `send` (`PRODUCER`) →
`process` (`CONSUMER`) → `invoke_agent`.

Every `spawn_agent` call chooses all parent turns, no parent turns, or a bounded
number of recent user-turn boundaries through its required `fork_turns` input.
Collaboration tools stay on the direct model surface by default; pass
`Team.codex({ exposure: new CodeModeTools() })` as `multiAgent` to expose them
through AI SDK code mode instead.

## Subscription models

`codex('gpt-5.5')` and `claude('claude-sonnet-4-6')` give an agent a model
through a ChatGPT or Claude Pro/Max login instead of an API key. They live in
[`@deepagents/providers`](../providers/README.md).
