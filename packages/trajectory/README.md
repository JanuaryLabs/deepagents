# @deepagents/trajectory

> **Status:** Claude Code and Codex read today (#6107); other agents come as
> adapters. Each decision is in [docs/adr](./docs/adr).

Read a coding agent's stored sessions (Claude Code transcripts, Codex rollouts)
as [ATIF](https://github.com/harbor-framework/harbor/blob/main/rfcs/0001-trajectory-format.md)
v1.8 trajectories: one ordered list of user, agent and system steps per session,
with tool calls, their results, metrics and the subagents nested inside.

Each agent is an `Adapter`. This package ships one for Claude Code and one for
Codex. An agent it does not cover gets an adapter of your own that returns the
same `Trajectory`, so every consumer reads every agent the same way.

The package only reads. It owns no store, index or schedule, and it has no
policy. Rules such as "the housekeeping is due" belong to the host; this package
gives the host the steps to decide from.

## Read the transcript a hook was given

```ts
import {
  ClaudeCodeAdapter,
  ClaudeCodeSession,
  ClaudeCodeSubagent,
} from '@deepagents/trajectory';

// SubagentStop reads the subagent's own transcript, never the parent's.
const session = input.agent_transcript_path
  ? new ClaudeCodeSubagent(input.agent_transcript_path)
  : new ClaudeCodeSession(input.transcript_path);
const { trajectory } = await new ClaudeCodeAdapter().read(session, {
  subagents: false,
});

const written = trajectory.steps
  .flatMap((step) => (step.source === 'agent' ? (step.tool_calls ?? []) : []))
  .filter((call) =>
    ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(call.function_name),
  )
  .map((call) => call.arguments.file_path ?? call.arguments.notebook_path);
```

## Find what the user typed

```ts
const typed = trajectory.steps.filter(
  (step) =>
    step.source === 'user' && step.extra?.claude_code?.origin === 'human',
);
```

A prompt typed while the agent works (a `queued_command` attachment) is a user
step too. Task notifications, peer messages and hand-backs are user steps with
their own `origin`, even when stored with `isMeta`. Skill bodies, command
expansions and other `isMeta` entries with no `origin` are system steps. See [ADR 0004](./docs/adr/0004-every-claude-code-entry-becomes-a-step-or-a-counted-diagnostic.md).

## Open the Claude Code store

```ts
import { homedir } from 'node:os';

import { ClaudeCodeStore, claudeCodeRoot } from '@deepagents/trajectory';

const store = new ClaudeCodeStore({
  root: claudeCodeRoot({ ...process.env, HOME: homedir() }),
});
```

`claudeCodeRoot` holds Claude Code's location rule: `CLAUDE_CONFIG_DIR` when it
is set and not empty, else `~/.claude`. It reads only the object you pass, so the
store still never reads the home folder or the environment itself
([ADR 0005](./docs/adr/0005-a-store-takes-its-root-path-and-never-reads-home-or-env.md)).

A hook or a CLI that needs only the path imports it from the `root` subpath,
whose module graph is `node:path` alone:

```ts
import { claudeCodeRoot } from '@deepagents/trajectory/root';
```

## Read a whole session after a /clear

```ts
const store = new ClaudeCodeStore({
  root: claudeCodeRoot({ ...process.env, HOME: homedir() }),
});
const session = await store.session(process.env.CLAUDE_CODE_SESSION_ID);
const { segments, missing } = await store.chain(session); // oldest first, linked by derived-from entries
const trajectories = await Promise.all(
  segments.map(({ session, run }) => store.adapter.read(session, { run })),
);
```

`missing` names each id the chain points to whose transcript is no longer in the
store. Each segment reads as its own trajectory. Its `run` places it in the
chain: read with `{ run }`, all segments share one `session_id` (the first id
of the chain), and each one names the next in `continued_trajectory_ref`. A
session read without `run` has its own id as `session_id`. See [ADR 0007](./docs/adr/0007-a-clear-chain-is-separate-trajectories-that-share-session-id-and-link-by-continued-trajectory-ref.md).

## Mine every session since a date

```ts
const store = new ClaudeCodeStore({
  root: claudeCodeRoot({ ...process.env, HOME: homedir() }),
});
const adapter = new ClaudeCodeAdapter();
for await (const listing of store.sessions({
  since: new Date('2026-11-20'),
})) {
  // the listing is the change index: session, id, changed; it reads no content
  const { cwd, headless } = await store.sessionInfo(listing); // only when you need them
  const { trajectory, diagnostics } = await adapter.read(listing.session);
  // …
}
```

## Read every agent the same way

Each store implements `Store` and each adapter carries `facts`, so a loop over
a list of stores names no agent, and a new agent is one more store in the list
([ADR 0013](./docs/adr/0013-every-store-and-adapter-gives-the-same-facts-so-a-consumer-needs-no-agent-name.md)).

```ts
import type { Store } from '@deepagents/trajectory';

async function* whatHappened(stores: Store<unknown>[], since: Date) {
  for (const store of stores) {
    for await (const listing of store.sessions({ since })) {
      // listing.id, listing.changed; store.sessionInfo(listing) for cwd and headless
      const { trajectory } = await store.adapter.read(listing.session);
      const { facts } = store.adapter;
      yield {
        id: listing.id,
        interrupts: facts.interrupts(trajectory),
        toolDenials: facts.toolDenials(trajectory), // kind 'refused' (by) | 'interrupted' | 'cancelled' | 'unrecognized', reason: the text the agent read
        answers: facts.answers(trajectory),
        prompts: facts.prompts(trajectory), // form 'typed' | 'command' | 'bash'
        toolCalls: facts.toolCalls(trajectory), // kind 'returned' (result, isError, resultTimestamp?) | 'unreturned'
        memoryWrites: (await store.memoryWrites(listing, trajectory)).writes,
        persistedOutputs: (await store.persistedOutputs(listing, trajectory))
          .outputs, // the full text of each output saved outside the transcript
      };
    }
  }
}
```

The host builds the list once, with the roots it chose:
`[new ClaudeCodeStore({ root }), new CodexStore({ root })]`. Merge the stores
newest first by `listing.changed`, the time `since` compares. A root without
its store's folder (`projects/`, Codex's `sessions/`) throws the file system's
error (ENOENT, ENOTDIR) from every listing, so a wrong or unmounted root fails
instead of listing nothing. An empty folder lists nothing, and Codex's
`archived_sessions/` may be absent: Codex creates it only when it archives a
thread. An agent that does not record a fact gives `[]`: Codex records no tool
denial, no answered dialog, no memory write and no persisted output. Each per-agent reader below keeps every detail its
agent records (`decision`, `during`, pasted blocks, …).

`toolDenials` gives each call whose result the agent marks denied, and `kind`
says what happened to it. Only a `refused` call was not allowed to run:

```ts
for (const denial of facts.toolDenials(trajectory)) {
  switch (denial.kind) {
    case 'refused': // denial.by: 'hook' | 'permission' | 'auto-mode' | 'user' | 'unrecorded'
      break;
    case 'interrupted': // it stopped before its result; it may have run
      break;
    case 'cancelled': // dropped before it ran; nobody judged the call
      break;
    case 'unrecognized': // denial.recorded: a kind the agent added since
      break;
  }
}
```

A refusal is by `unrecorded` when the agent's record does not say who refused.
Its `reason` can read like a hook's or like a permission rule's, but the words
are no proof, so the package does not guess.

`toolCalls` joins each call of the trajectory and its subagents to its result,
in transcript order, so a host never matches `tool_calls` to
`observation.results` by `source_call_id` itself:

```ts
for (const call of facts.toolCalls(trajectory)) {
  if (call.kind === 'unreturned') continue; // the session stopped before the result
  // call.trajectoryId, call.stepId, call.timestamp, call.tool, call.arguments
  // call.result: the text the transcript kept; call.isError
  // call.resultTimestamp: when the result came back, absent when the record gives none
}
```

A step has the time of its first entry, which is often a thinking or text
block, and a call can come seconds later. So `call.timestamp` is the time of the
call's own entry, and `resultTimestamp` the time its result came back.

A result Claude Code saved to `tool-results/` is its `<persisted-output>`
preview in `result`, which is what the agent saw. `store.persistedOutputs()`
gives the full text of each such output; join the two by `toolCallId`:

```ts
const { outputs, diagnostics } = await store.persistedOutputs(
  listing,
  trajectory,
);
// outputs: { trajectoryId, stepId, toolCallId, text }[]
// diagnostics: a missing_persisted_output for each saved output whose file is gone
```

`ClaudeCodeStore` finds each file by its name in the session's own
`projects/<project>/<id>/tool-results/` (a subagent's outputs are there too),
never at the absolute path the transcript records, which goes stale when a
project folder moves. Codex saves no output elsewhere: it cuts a long output
inside the rollout.

Over one day of real sessions on 2026-12-04 (218 Claude Code sessions, and 8
Codex threads over 7 days), each fact count equals its per-agent reader's:
44 interrupts, 402 tool denials, 294 answers, 490 prompts and 81 memory writes
in Claude Code; 3 interrupts and 25 prompts in Codex.

## Read Claude Code memory

Claude Code keeps one memory per Markdown file with YAML frontmatter, beside a
`MEMORY.md` index ([ADR 0011](./docs/adr/0011-the-package-also-reads-the-memory-that-agents-keep-between-sessions.md)).
The files on disk are the state; a transcript holds only part of their history.

```ts
const store = new ClaudeCodeStore({
  root: claudeCodeRoot({ ...process.env, HOME: homedir() }),
});
for await (const { project, folder } of store.memoryFolders()) {
  const { memories, index, diagnostics } = await folder.read();
  for (const memory of memories) {
    // name, description, type, body, originSessionId, modified, frontmatter
  }
}
```

A folder that `autoMemoryDirectory` moves out of the store opens at its path:

```ts
const folder = new ClaudeCodeMemoryFolder({ path: '/work/memory' });
```

A file with no `---` fence or with invalid YAML is an
`invalid_memory_frontmatter` diagnostic. A missing or empty `name` or
`description`, or a `type` other than `user`, `feedback`, `project` or
`reference`, is an `invalid_memory_field` diagnostic. Neither becomes a record.

```ts
const { diagnostics } = await folder.read();
for (const { code, path, message } of diagnostics)
  console.warn(code, path, message);
```

`index.loaded` is the part of `MEMORY.md` that Claude Code loads into each
session: the trimmed text, cut to its first 200 lines and then at the last line
end before 25,000 characters. Compare it with `index.text` to see what a session
does not see.

```ts
const { index } = await folder.read();
if (index && index.loaded.length < index.text.trim().length) {
  // the tail of MEMORY.md never reaches a session
}
```

## What a session did to memory

`folder.activity(trajectory)` lists what one trajectory and its embedded
subagents did to the folder's files, in step order: the session's steps, then
each subagent's. A Stop hook reads its own session:

```ts
const session = new ClaudeCodeSession(input.transcript_path);
const { trajectory } = await new ClaudeCodeAdapter().read(session);
const folder = new ClaudeCodeMemoryFolder({
  path: session.memoryPath, // projects/<project>/memory
});
const { events, diagnostics } = folder.activity(trajectory);
for (const event of events) {
  if (event.kind === 'created' || event.kind === 'updated') {
    // event.after is the text that reached disk, stamp included
  }
}
```

| Kind                  | From                                                                                  | Text                                                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`                | a `Read` call that succeeded                                                          | none                                                                                                                                                  |
| `recalled`            | a `relevant_memories` attachment: the CLI put the memory in context, no tool call did | none                                                                                                                                                  |
| `created` / `updated` | a `Write` (`toolUseResult.type` `create` / `update`)                                  | `after` is `toolUseResult.content`, never the tool input; `before` is `originalFile`, null for a new file or one too large to keep                    |
| `edited`              | an `Edit`                                                                             | `before` is `originalFile`; `after` is `before` with the result's `structuredPatch` applied, which holds the CLI's stamp; null when either is unknown |

A file is in the folder when its absolute path, resolved, is a `*.md` directly
inside `folder.path`. An errored call, a `staged` write (not written) and a
call with no result are no event. `trajectoryId` is the `trajectory_id` of the
trajectory that holds the step, or its `session_id` when it has none, as a main
transcript has none.

An `edited` event with a null `after` happens: on 2026-12-03, 545 of 2,117
memory edits in 90 days of transcripts kept no `originalFile`. An edit's
`oldString` → `newString` is not the text on disk: the CLI stamps the
frontmatter on each edit too, and 1,346 of 1,572 edits that kept an
`originalFile` reached disk as something other than the plain replacement.
`MultiEdit` is not read: no transcript of the last 90 days calls it.

A write whose `before` is not the previous write's `after` for the same file, in
step time, is a `memory_changed_outside_tools` diagnostic: something outside the
tools (a shell, a script, another session) changed the file in between.

The history of one memory is a full read of each session (`store.sessions()`,
`adapter.read()`, `activity()`); there is no prefilter. Measured on 2026-12-03
over 7 days: 233 sessions read in full in 22.1 s; a raw text prefilter took
8.9 s and kept 114 of them (49%), so a prefilter saves nothing.

## What the user did in a session

Eight readers give, in step order, what one trajectory and its subagents
record about the user's own actions. Each item names its trajectory and step,
so the steps around it are one lookup away.

```ts
const { trajectory } = await new ClaudeCodeAdapter().read(session);
for (const denial of claudeCodeToolDenials(trajectory)) {
  if (denial.kind === 'refused' && denial.by === 'hook') {
    // denial.event 'PreToolUse', denial.tool 'Bash', denial.reason: the hook's own words
  }
}
for (const prompt of claudeCodePrompts(trajectory)) {
  if (prompt.form === 'typed') {
    // prompt.text: the user's own words; prompt.pasted: what they pasted
  }
}
```

| Reader                      | From                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claudeCodePrompts(t)`      | `typed`: a user step with origin `human`, its `<pasted_content>` blocks apart; `command`: a `<command-name>` row; `bash`: a `<bash-input>` row. A plugin, peer or headless row is none.                                                                                                                                                                                                                                                                                    |
| `claudeCodeInterrupts(t)`   | the user row `[Request interrupted by user]` (`response`) or `… for tool use]` (`tool_use`), which has no origin                                                                                                                                                                                                                                                                                                                                                           |
| `claudeCodeToolDenials(t)`  | a result with a `toolDenialKind`. `permission-rule`: refused by `hook` when the text opens with `<event>:<tool> hook error: ` or the `permissionDecision.reasonType` is `hook`, by `permission` with any other `permissionDecision`, and by `unrecorded` with none; `automode-blocked` and `automode-unavailable`: refused by `auto-mode`, with the `classifier`; `user-rejected`: refused by `user`; `interrupted` and `cancelled` as they are; any other: `unrecognized` |
| `claudeCodeAnswers(t)`      | an AskUserQuestion result's `answers` and the `notes` of its `annotations`                                                                                                                                                                                                                                                                                                                                                                                                 |
| `codexInterrupts(t)`        | a `turn_aborted` event, with Codex's `reason` (`interrupted`, `replaced`, `review_ended`)                                                                                                                                                                                                                                                                                                                                                                                  |
| `codexPrompts(t)`           | a user step `CodexAdapter` made from a typed message (`content_item_kinds` `user.text` or `user.image`, or an older message with no kinds and no injected tag); no `origin_kind`, no compaction summary                                                                                                                                                                                                                                                                    |
| `claudeCodeLoadedSkills(t)` | the `isMeta` row that opens with `Base directory for this skill:`; named by the `Skill` call its `sourceToolUseID` names (`toolCallId`), else by the `/name` row before it                                                                                                                                                                                                                                                                                                 |
| `codexLoadedSkills(t)`      | the system step of an injected `<skill><name>…</name><path>…</path>` user message (`skills.selected_skill_instructions`)                                                                                                                                                                                                                                                                                                                                                   |

Measured on 2026-12-03 and 2026-12-04, each reader matches the raw rows one for one (loaded skills: 491 Claude Code, 450 of them linked to their `Skill` call, and 216 Codex): over 213
Claude Code transcripts of 3 days, 391 tool denials, 57 interrupts and 528
answers; over 248, 775 typed prompts, 61 commands and 44 bash commands; over
593 Codex threads since 2026-10-01, 311 interrupts for 311 `turn_aborted`
events. Which of these count as a correction is the caller's call.

## Read Codex history

```ts
const store = new CodexStore({ root: join(homedir(), '.codex') });
const adapter = new CodexAdapter();
for await (const thread of store.threads({ since })) {
  const { trajectory } = await adapter.read(thread); // .jsonl and .jsonl.zst
}
```

## Read Codex memory

Codex keeps one memory record per thread in sqlite (`stage1_outputs`), one
database per memory version, beside a folder of files its consolidation agent
writes ([ADR 0011](./docs/adr/0011-the-package-also-reads-the-memory-that-agents-keep-between-sessions.md)).
A v1 record carries the thread's raw memory; a v2 record does not.

```ts
const store = new CodexStore({ root: join(homedir(), '.codex') });
const bank = store.memories('v1'); // memories_1.sqlite and memories/
const { threads, diagnostics } = await bank.threads();
for (const memory of threads) {
  // threadId, rolloutSummary, slug, sourceUpdatedAt, generatedAt, usageCount, lastUsage
  if (memory.version === 'v1') console.log(memory.rawMemory);
  const thread = await store.thread(memory.threadId); // the thread it was made from
}
const summary = await bank.summary(); // memory_summary.md, put into each session
const handbook = await bank.handbook(); // MEMORY.md
```

A bank opens at any paths:

```ts
const bank = new CodexMemoryBank({
  version: 'v2',
  database: '/backup/memories_v2_1.sqlite',
  folder: '/backup/memories_v2',
});
```

A missing database is a bank with no thread. A row with a blank summary, a v1
row without its raw memory, or a time that is not whole Unix seconds is an
`invalid_memory_row` diagnostic, never a record.

Codex records a memory read as a `memory_citation` on an agent message, which
no trajectory step holds, so `citations()` reads the thread's rollout files itself:

```ts
const { citations } = await bank.citations(thread);
for (const { path, lineStart, lineEnd, note, threadIds } of citations) {
  // path is relative to the bank folder, such as MEMORY.md
}
```

It reads the thread's own rollouts; pass a subagent from `thread.subagents` to
read its. On ~/.codex on 2026-12-03: 7 v1 records and 0 v2 records; each v1
`threadId` resolved with `thread()` (6 of 7 only in `archived_sessions/` as
`.jsonl.zst`), in 26 to 82 ms each; the 392 threads changed since 2026-11-01
hold 197 citation entries in 56 threads, read in 3.1 s.

## Write your own adapter

```ts
import type { Adapter, Facts, ReadResult } from '@deepagents/trajectory';

class GooseAdapter implements Adapter<GooseSession> {
  readonly agent = 'goose';
  readonly facts: Facts = {
    // Read each fact from the extra your read() keeps; [] for a fact Goose does not record.
    interrupts: () => [],
    toolDenials: () => [],
    answers: () => [],
    prompts: (trajectory) => [],
    toolCalls: (trajectory) => [],
  };
  async read(session: GooseSession): Promise<ReadResult> {
    // Read the store, then return { trajectory, diagnostics } in ATIF v1.8.
  }
}
```

A `Store<GooseSession>` beside it (`adapter`, `sessions({ since })`,
`sessionInfo(listing)`, `memoryWrites(listing, trajectory)`, `persistedOutputs(listing, trajectory)`) lets every loop over `Store[]` read Goose
with no change.

## Read a transcript from another language

```sh
npx --yes --package=@deepagents/trajectory@<version> trajectory read claude-code <transcript.jsonl>
```

It prints `{"trajectory": <ATIF v1.8>, "diagnostics": [<Diagnostic>]}` as one
line of JSON on stdout, with subagents included ([ADR 0010](./docs/adr/0010-a-cli-prints-a-trajectory-as-json-for-callers-in-other-languages.md)).

| Exit | Meaning                                                                                                                                                           |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | the JSON is on stdout                                                                                                                                             |
| `2`  | `trajectory: <message>` on stderr (a `SessionReadError`, or a path that is not a main transcript), or the usage line for a wrong command, agent or argument count |

## Signatures

```ts
// The port.
export interface Adapter<Session> {
  readonly agent: string; // ATIF agent.name: 'claude-code', 'codex', …
  read(session: Session, options?: ReadOptions): Promise<ReadResult>;
  readonly facts: Facts;
}

// The common contract (ADR 0013).
export interface Store<Session> {
  readonly adapter: Adapter<Session>;
  sessions(options: { since: Date }): AsyncIterable<Listing<Session>>; // newest first; reads no session content
  sessionInfo(listing: Listing<Session>): Promise<SessionInfo>; // reads one session; throws the file system's error when it is gone or unreadable
  memoryWrites(listing: Listing<Session>, trajectory: Trajectory): Promise<MemoryWrites>; // { writes, diagnostics }; no writes for an agent with no memory folder
  persistedOutputs(listing: Listing<Session>, trajectory: Trajectory): Promise<PersistedOutputs>; // { outputs, diagnostics }; none for an agent that saves no output elsewhere
}
export interface Listing<Session> {
  readonly session: Session;
  readonly id: string; // the Claude Code session id, the Codex root thread id
  readonly changed: Date; // the change time since compares
}
export interface SessionInfo {
  readonly cwd?: string; // absent when the session's record names none
  readonly headless?: boolean; // Claude Code entrypoint 'sdk-cli', Codex source 'exec'; absent when the record does not say how it started
}
export interface Facts {
  interrupts(trajectory: Trajectory): Interrupt[];
  toolDenials(trajectory: Trajectory): ToolDenial[];
  answers(trajectory: Trajectory): Answer[];
  prompts(trajectory: Trajectory): Prompt[];
  toolCalls(trajectory: Trajectory): ToolCallFact[]; // each call of the trajectory and its subagents, joined to its result
}
export type ToolCallFact = ReturnedToolCall | UnreturnedToolCall; // kind 'returned' (result, isError, resultTimestamp?) | 'unreturned'; timestamp? is the call's own time, not its step's
// Each fact names its trajectoryId (a subagent's own id for a subagent) and stepId.
export type Interrupt = { trajectoryId: string; stepId: number };
export type ToolDenial = RefusedToolCall | InterruptedToolCall | CancelledToolCall | UnrecognizedToolDenial;
export interface RefusedToolCall { kind: 'refused'; by: 'hook' | 'permission' | 'auto-mode' | 'user' | 'unrecorded'; trajectoryId; stepId; toolCallId: string; tool: string; reason: string } // it did not run; reason: the text the agent read; by 'unrecorded': the record does not say who refused
export interface InterruptedToolCall { kind: 'interrupted'; trajectoryId; stepId; toolCallId: string; tool: string; reason: string } // it may have run
export interface CancelledToolCall { kind: 'cancelled'; trajectoryId; stepId; toolCallId: string; tool: string; reason: string } // dropped before it ran
export interface UnrecognizedToolDenial { kind: 'unrecognized'; recorded: string; trajectoryId; stepId; toolCallId: string; tool: string; reason: string } // recorded: the kind as the agent wrote it
export interface Answer { trajectoryId; stepId; answers: readonly { question: string; answer: string; notes?: string }[] }
export interface Prompt { trajectoryId; stepId; form: 'typed' | 'command' | 'bash'; text: string }
export interface MemoryWrite { trajectoryId; stepId; toolCallId: string; path: string; kind: 'created' | 'updated' | 'edited'; after: string | null; before: string | null }
export interface PersistedOutput { trajectoryId; stepId; toolCallId: string; text: string } // the full text of a tool output saved outside the transcript
export interface PersistedOutputs { outputs: readonly PersistedOutput[]; diagnostics: readonly Diagnostic[] }
export interface ReadOptions {
  subagents?: boolean; // default true
  run?: { id: string; continuedBy?: string }; // the /clear-chain run: ATIF session_id and continued_trajectory_ref of the root; without it, the session's own id
}
export interface ReadResult { trajectory: Trajectory; diagnostics: Diagnostic[] }
export interface Diagnostic { code: DiagnosticCode; path: string; line?: number; count?: number; entryType?: string; message: string }
export type DiagnosticCode =
  | 'invalid_json_line'    // a line that does not parse
  | 'partial_last_line'    // the agent is still writing it
  | 'unmapped_entry'       // bookkeeping that has no step (counted by type)
  | 'sidechain_entry'      // an isSidechain row inside a main transcript
  | 'orphan_tool_result'   // a result whose call is not in the transcript
  | 'unlinked_subagent'    // a subagent whose spawning call is not found
  | 'unreadable_subagent'  // a subagent transcript that cannot be read
  | 'unreadable_session'   // no read returns it: the code a consumer gives a SessionReadError it keeps as a diagnostic
  | 'invalid_memory_frontmatter' // a memory file with no --- fence, or YAML that does not parse to a mapping
  | 'invalid_memory_field'       // a memory's name or description is missing or empty, or its type is not one of the four
  | 'memory_changed_outside_tools' // a memory write whose before is not the previous write's after
  | 'invalid_memory_row'           // a Codex stage1_outputs row that does not fit its version's record
  | 'invalid_memory_citation'      // a Codex memory_citation without entries or rolloutIds, or an entry without path, lines or note
  | 'missing_persisted_output';    // the transcript names a saved tool output whose file is gone

// Claude Code.
export function claudeCodeRoot(env: { CLAUDE_CONFIG_DIR?: string; HOME: string }): string; // CLAUDE_CONFIG_DIR when set and not empty, else <HOME>/.claude
export class ClaudeCodeStore implements Store<ClaudeCodeSession> {
  constructor(options: { root: string }); // the folder that holds projects/; listing a root without it throws ENOENT or ENOTDIR
  readonly adapter: ClaudeCodeAdapter;
  sessions(options: { since: Date }): AsyncIterable<Listing<ClaudeCodeSession>>; // changed: the newest mtime of the main transcript and its subagent transcripts
  sessionInfo(listing: Listing<ClaudeCodeSession>): Promise<SessionInfo>; // the first cwd and entrypoint of the transcript, read line by line
  memoryWrites(listing: Listing<ClaudeCodeSession>, trajectory: Trajectory): Promise<MemoryWrites>; // writes to projects/<project>/memory beside the transcript
  persistedOutputs(listing: Listing<ClaudeCodeSession>, trajectory: Trajectory): Promise<PersistedOutputs>; // files of projects/<project>/<id>/tool-results/, found by name
  session(sessionId: string): Promise<ClaudeCodeSession | undefined>;
  chain(session: ClaudeCodeSession): Promise<ClaudeCodeChain>;
  memoryFolders(): AsyncIterable<{ project: string; folder: ClaudeCodeMemoryFolder }>; // each projects/<project>/memory
}
export interface ClaudeCodeChain {
  readonly segments: readonly ClaudeCodeSegment[]; // oldest first
  readonly missing: readonly string[]; // ids the chain names whose transcript is gone
}
export interface ClaudeCodeSegment {
  readonly session: ClaudeCodeSession;
  readonly run: { readonly id: string; readonly continuedBy?: string }; // the chain's first id; the next segment's transcript, absent on the last
}
export class ClaudeCodeSession {
  constructor(transcriptPath: string); // a main transcript; touches no disk; TypeError on a path that is not <session-id>.jsonl
  readonly sessionId: string;
  readonly transcriptPath: string;
  readonly subagentsPath: string; // <project>/<id>/subagents
  readonly toolResultsPath: string; // <project>/<id>/tool-results
  readonly memoryPath: string; // <project>/memory
}
export class ClaudeCodeSubagent {
  constructor(transcriptPath: string); // <session>/subagents/agent-<id>.jsonl; TypeError on any other path
  readonly agentId: string;
  readonly sessionId: string; // the session that started it
  readonly transcriptPath: string;
}
export class ClaudeCodeMemoryFolder {
  constructor(options: { path: string }); // the folder that holds the *.md memories and MEMORY.md
  readonly path: string;
  read(): Promise<ClaudeCodeMemoryRead>; // a file that fails to parse is a diagnostic, never a record
  activity(trajectory: Trajectory): { events: ClaudeCodeMemoryActivity[]; diagnostics: Diagnostic[] }; // its steps, then its subagents'
}
// trajectoryId: the step's trajectory_id, or session_id when it has none; each reader walks its steps, then its subagents'
export function claudeCodePrompts(trajectory: Trajectory): ClaudeCodePrompt[];
export type ClaudeCodePrompt =
  | { form: 'typed'; trajectoryId: string; stepId: number; text: string; pasted: string[] } // text without its pasted blocks
  | { form: 'command'; trajectoryId: string; stepId: number; text: string; name: string; args: string } // name '/clear'
  | { form: 'bash'; trajectoryId: string; stepId: number; text: string }; // the ! command
export function claudeCodeInterrupts(trajectory: Trajectory): { trajectoryId: string; stepId: number; during: 'response' | 'tool_use' }[];
export function claudeCodeToolDenials(trajectory: Trajectory): ClaudeCodeToolDenial[];
export type ClaudeCodeToolDenial = // the common ToolDenial, and on a refusal what only Claude Code records
  | ClaudeCodeHookDenial // RefusedToolCall & { by: 'hook'; event: string }
  | ClaudeCodeAutoModeDenial // RefusedToolCall & { by: 'auto-mode'; classifier: 'blocked' | 'unavailable'; decision?: ClaudeCodePermissionDecision }
  | ClaudeCodePermissionDenial // RefusedToolCall & { by: 'permission'; decision: ClaudeCodePermissionDecision }
  | ClaudeCodeUserDenial // RefusedToolCall & { by: 'user'; decision?: ClaudeCodePermissionDecision }
  | ClaudeCodeUnrecordedDenial // RefusedToolCall & { by: 'unrecorded' }
  | InterruptedToolCall | CancelledToolCall | UnrecognizedToolDenial;
export interface ClaudeCodePermissionDecision { decision: 'reject'; source: string; reasonType?: string; reasonCode?: string; ruleSource?: string; classifierCategory?: string }
export function claudeCodeAnswers(trajectory: Trajectory): { trajectoryId: string; stepId: number; toolCallId: string; answers: { question: string; answer: string; notes?: string }[] }[];
export function codexInterrupts(trajectory: Trajectory): { trajectoryId: string; stepId: number; reason: CodexTurnAbortReason }[];
export function codexPrompts(trajectory: Trajectory): { form: 'typed'; trajectoryId: string; stepId: number; text: string }[];
export function claudeCodeLoadedSkills(trajectory: Trajectory): { trajectoryId: string; stepId: number; name: string; skillFile: string; toolCallId?: string }[]; // stepId: the step that holds the body
export function codexLoadedSkills(trajectory: Trajectory): { trajectoryId: string; stepId: number; name: string; skillFile: string | undefined }[];
export function walkSteps(trajectory: Trajectory): Generator<{ trajectoryId: string; step: Step }>; // main steps, then each subagent's
export type CodexTurnAbortReason = 'interrupted' | 'replaced' | 'review_ended' | (string & {});
export type ClaudeCodeMemoryActivity = // trajectoryId: the step's trajectory_id, or session_id when it has none
  | { kind: 'read'; path: string; trajectoryId: string; stepId: number; toolCallId: string }
  | { kind: 'recalled'; path: string; trajectoryId: string; stepId: number } // a relevant_memories attachment
  | { kind: 'created' | 'updated'; path: string; trajectoryId: string; stepId: number; toolCallId: string; after: string; before: string | null }
  | { kind: 'edited'; path: string; trajectoryId: string; stepId: number; toolCallId: string; after: string | null; before: string | null };
export interface ClaudeCodeMemoryRead {
  readonly memories: readonly ClaudeCodeMemory[];
  readonly index: ClaudeCodeMemoryIndex | undefined; // MEMORY.md; undefined when the folder has none
  readonly diagnostics: readonly Diagnostic[];
}
export type ClaudeCodeMemoryType = 'user' | 'feedback' | 'project' | 'reference';
export interface ClaudeCodeMemory {
  readonly path: string;
  readonly name: string;
  readonly description: string;
  readonly type: ClaudeCodeMemoryType;
  readonly body: string; // the text after the closing --- and the blank lines that follow it
  readonly layout: 'metadata' | 'flat'; // metadata.type (current template) or a top-level type (older)
  readonly originSessionId: string | undefined; // undefined on files the CLI never stamped
  readonly modified: Date | undefined;
  readonly changed: Date; // the file's mtime
  readonly frontmatter: Readonly<Record<string, unknown>>; // as parsed, unknown keys kept
}
export interface ClaudeCodeMemoryIndex {
  readonly path: string;
  readonly text: string;
  readonly loaded: string; // what Claude Code loads: first 200 lines, then cut at a line end before 25,000 characters
}
export class ClaudeCodeAdapter implements Adapter<ClaudeCodeSession | ClaudeCodeSubagent> { readonly agent = 'claude-code'; readonly facts: Facts }

// Codex.
export class CodexStore implements Store<CodexThread> {
  constructor(options: { root: string }); // the folder that holds sessions/ and archived_sessions/; listing a root without sessions/ throws ENOENT or ENOTDIR, archived_sessions/ may be absent
  readonly adapter: CodexAdapter;
  threads(options: { since: Date }): AsyncIterable<CodexThread>;
  sessions(options: { since: Date }): AsyncIterable<Listing<CodexThread>>; // the threads() threads; changed: the newest rollout of the thread and its subagents
  sessionInfo(listing: Listing<CodexThread>): Promise<SessionInfo>; // cwd and source of the root thread's session_meta
  memoryWrites(listing: Listing<CodexThread>, trajectory: Trajectory): Promise<MemoryWrites>; // always []
  persistedOutputs(listing: Listing<CodexThread>, trajectory: Trajectory): Promise<PersistedOutputs>; // always []: Codex cuts a long output inside the rollout
  thread(threadId: string): Promise<CodexThread | undefined>; // sessions/ or archived_sessions/, .jsonl or .jsonl.zst, with its subagents
  memories(version: CodexMemoryVersion): CodexMemoryBank; // memories{,_v2}_1.sqlite and memories{,_v2}/
}
export type CodexMemoryVersion = 'v1' | 'v2';
export class CodexMemoryBank {
  constructor(options: { version: CodexMemoryVersion; database: string; folder: string });
  threads(): Promise<{ threads: CodexThreadMemory[]; diagnostics: Diagnostic[] }>; // newest source_updated_at first; a missing database is none
  summary(): Promise<string | undefined>; // memory_summary.md
  handbook(): Promise<string | undefined>; // MEMORY.md
  citations(thread: CodexThread | CodexSubagentThread): Promise<{ citations: CodexMemoryCitation[]; diagnostics: Diagnostic[] }>; // its own rollouts
}
export type CodexThreadMemory =
  | (CodexThreadMemoryBase & { version: 'v1'; rawMemory: string })
  | (CodexThreadMemoryBase & { version: 'v2' });
export interface CodexThreadMemoryBase {
  readonly threadId: string;
  readonly rolloutSummary: string;
  readonly slug: string | undefined; // undefined for a null or empty rollout_slug
  readonly sourceUpdatedAt: Date;
  readonly generatedAt: Date;
  readonly usageCount: number; // 0 when no message cited it
  readonly lastUsage: Date | undefined;
}
export interface CodexMemoryCitation {
  readonly path: string; // relative to the bank folder
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly note: string;
  readonly threadIds: readonly string[]; // the message's rolloutIds
}
export class CodexThread {
  constructor(threadId: string, rolloutPaths: readonly string[], subagents?: readonly CodexSubagentThread[], meta?: { source?: CodexSessionSource; originator?: string });
  readonly threadId: string;
  readonly rolloutPaths: readonly string[]; // the original first, then any a revert wrote
  readonly subagents: readonly CodexSubagentThread[]; // every thread under it, flat
  readonly source: CodexSessionSource | undefined; // session_meta: 'exec' for codex exec and the SDKs, 'vscode', 'cli', 'subagent_<kind>'
  readonly originator: string | undefined; // session_meta: 'codex_exec', 'codex_sdk_ts', 'Codex Desktop', …
}
export interface CodexSubagentThread { readonly threadId: string; readonly rolloutPaths: readonly string[] }
export class CodexAdapter implements Adapter<CodexThread> { readonly agent = 'codex'; readonly facts: Facts } // toolDenials and answers are []

// ATIF v1.8, ported from Harbor's models (docs/ported-from-harbor-atif.md).
export const ATIF_SCHEMA_VERSION = 'ATIF-v1.8';
export type Trajectory, Step, UserStep, AgentStep, SystemStep, ToolCall, Observation,
  ObservationResult, Metrics, FinalMetrics, Agent, ContentPart, SubagentTrajectoryRef;

// Errors.
export class SessionReadError extends Error { readonly path: string } // missing or unreadable; cause attached

// The bin (package.json "bin").
// trajectory read claude-code <transcript.jsonl>  →  stdout: JSON.stringify({ trajectory, diagnostics })
```

## What each call does underneath

| Call                                         | Underneath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `new ClaudeCodeSession(p)`                   | Takes the id from the file name; touches no disk.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ClaudeCodeStore.sessions({ since })`        | Walks `projects/*/*.jsonl` and stats each main transcript and its `<id>/subagents/*.jsonl`. Yields each session whose newest mtime of those is since `since`, newest first; it reads no transcript content (ADR 0008). Subagent files are not sessions.                                                                                                                                                                                                                                    |
| `ClaudeCodeStore.sessionInfo(l)`             | Reads the listing's transcript line by line, parsing only lines that name `cwd` or `entrypoint`, and stops once it has the first of each, or at the end. `headless` is `entrypoint === 'sdk-cli'`. A transcript that is gone or unreadable throws the file system's error.                                                                                                                                                                                                                 |
| `ClaudeCodeStore.session(id)`                | Looks for `projects/*/<id>.jsonl`.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `ClaudeCodeStore.chain(s)`                   | Reads each transcript's `derived-from` entry back to the first segment. It follows every `claude_code_session` it names (any `via`), skips ids already in the chain, looks beside the current transcript first, then in every project. Gives each segment its run: the chain's first id and the next segment's transcript.                                                                                                                                                                 |
| `ClaudeCodeStore.memoryFolders()`            | Yields `projects/*/memory` for each project that has that folder.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ClaudeCodeStore.memoryWrites(l, t)`         | Runs `ClaudeCodeMemoryFolder.activity(t)` on `projects/<project>/memory` beside the listing's transcript and keeps its created, updated and edited events; touches no disk.                                                                                                                                                                                                                                                                                                                |
| `ClaudeCodeStore.persistedOutputs(l, t)`     | Walks the tool calls of the trajectory and its subagents. Takes each result's pointer from `extra.claude_code.tool_use_result.persistedOutputPath`, else from the `<persisted-output>` header (parse-cc 0.2.0's pattern), and reads the file of that name in `projects/<project>/<id>/tool-results/` beside the listing's transcript: a `.json` file's text blocks joined by newlines, any other file as UTF-8. ENOENT is a `missing_persisted_output` diagnostic; any other error throws. |
| `ClaudeCodeMemoryFolder.read()`              | Reads each `*.md` file directly in the folder (not `team/`, `logs/` or other subfolders), strips a BOM, matches the `---` fences and parses the frontmatter with `yaml`. `MEMORY.md` is the index; other `MEMORY*.md` files are skipped. Read over 86 folders (2,678 memories, 40 diagnostics) in 534 ms on 2026-12-03.                                                                                                                                                                    |
| `ClaudeCodeMemoryFolder.activity(t)`         | Walks the trajectory's steps, then each subagent's, depth first. Reads `Read`, `Write` and `Edit` calls whose `file_path` is in the folder, with their results from `extra.claude_code.tool_use_result`, and `relevant_memories` attachments. Applies an edit's `structuredPatch` to `originalFile`. Over 33 sessions of two projects since 2026-11-26: 34 s, 100 events.                                                                                                                  |
| `claudeCodePrompts(t)` and the other readers | Walk the trajectory's steps, then each subagent's. Read `origin` and the fixed tags of user steps, `tool_denial_kind`, `permission_decision` and `tool_use_result` from a result's `extra.claude_code`, and `event_msg`, `role`, `origin_kind` and `is_compact_summary` from a Codex step's `extra.codex`. No I/O.                                                                                                                                                                         |
| `adapter.facts.*(t)`                         | Calls the agent's own reader (`claudeCodeInterrupts`, `codexPrompts`, …) and keeps the common fields; `[]` for a fact the agent does not record.                                                                                                                                                                                                                                                                                                                                           |
| `ClaudeCodeAdapter.read(s)`                  | Reads the transcript whole and splits it into lines (ADR 0008's amendment). It maps every entry by the [mapping table](#claude-code-entry-→-atif), pairs each `tool_use` with its `tool_result` by id, and reads `<id>/subagents/agent-*.jsonl` plus `.meta.json` into `subagent_trajectories`.                                                                                                                                                                                            |
| `CodexStore.threads({ since })`              | Walks `sessions/` and `archived_sessions/` (`.jsonl`, `.jsonl.zst`), reads each rollout's first line (`session_meta`, decompressing only that far) and groups a subagent thread under its parent: the meta's `session_id` when it differs from the thread id, else `parent_thread_id`. Subagents come sorted by thread id.                                                                                                                                                                 |
| `CodexStore.sessions({ since })`             | The same walk as `threads()`, yielding each root thread with the newest mtime among its and its subagents' rollouts.                                                                                                                                                                                                                                                                                                                                                                       |
| `CodexStore.sessionInfo(l)`                  | Reads the first line (`session_meta`) of the root thread's original rollout again: its `cwd`, and `headless` for `source: 'exec'`. A rollout that is gone or unreadable throws the file system's error.                                                                                                                                                                                                                                                                                    |
| `CodexStore.thread(id)`                      | Lists the rollout file names, takes those that carry the id, and reads the `session_meta` only of rollouts whose file-name time lies between the thread's start and the last change of the threads found so far, to find the threads under it; the thread's `session_meta` timestamp, the same start in UTC, turns the writer's local name times into UTC. A `.jsonl.zst` beside its `.jsonl` is skipped, as Codex skips it.                                                               |
| `CodexStore.memories(v)`                     | Builds the bank at `memories_1.sqlite` and `memories/` (v1) or `memories_v2_1.sqlite` and `memories_v2/` (v2); touches no disk.                                                                                                                                                                                                                                                                                                                                                            |
| `CodexMemoryBank.threads()`                  | Opens the database read-only with `@zukhruf/sqlite-open` for one `SELECT` over `stage1_outputs` and closes it; reads times as Unix seconds.                                                                                                                                                                                                                                                                                                                                                |
| `CodexMemoryBank.summary()`, `handbook()`    | Reads `memory_summary.md` or `MEMORY.md` in the folder; undefined when the file is not there.                                                                                                                                                                                                                                                                                                                                                                                              |
| `CodexMemoryBank.citations(t)`               | Reads each rollout of the thread whole (decoding `.zst`), and parses each line that holds `"memory_citation"`: an `item_completed` `AgentMessage` item, or a legacy `agent_message` event.                                                                                                                                                                                                                                                                                                 |
| `CodexAdapter.read(t)`                       | Decodes `.zst` with `node:zlib` `zstdDecompressSync`, reads every rollout line itself and maps it by the [mapping table](#codex-rollout-line--atif); a `history_base` chain marks lines a revert replaced, `subagent_history_start_ordinal` marks inherited history.                                                                                                                                                                                                                       |

Speed, measured on this Mac on 2026-11-27 (a measurement, not a test: the
repo's `no-wall-clock-bound` rule forbids timing bounds in tests):

- `CodexAdapter` reads all 593 Codex threads since 2026-10-01 in 9.5 s (2026-12-04; meticulous, which it replaced, took 12.9 s);
- a whole-file read of 24 h of transcripts (835 files, 311k entries) takes 3.7 s warm.

## Claude Code entry → ATIF

| Entry                                                                                                              | Becomes                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user` with an `origin` (typed prompts, peer messages, task notifications; `isMeta` or not)                        | `UserStep`; `extra.claude_code.origin` = `origin.kind` (`human`, `peer`, `task-notification`, …)                                                                                                                                                                                                      |
| `user`, `isMeta`, no `origin` (skill bodies, command expansions)                                                   | `SystemStep`, `extra.claude_code.is_meta: true`                                                                                                                                                                                                                                                       |
| `user`, text content, no `origin`, not `isMeta` (Claude Code builds before `origin`)                               | `UserStep` with no `extra.claude_code.origin`: its author is unknown, so it never counts as typed                                                                                                                                                                                                     |
| `user` with `tool_result` blocks                                                                                   | `ObservationResult` on the agent step that made the call; `toolUseResult` goes in `result.extra.claude_code.tool_use_result`                                                                                                                                                                          |
| `assistant` (entries with one `message.id` merge into one step)                                                    | `AgentStep`: text → `message`, `thinking` → `reasoning_content`, `tool_use` → `tool_calls`, each with its own entry's time in `extra.claude_code.timestamp`, `usage` → `metrics`, its `input_tokens`, `cache_creation_input_tokens` and `cache_read_input_tokens` also in `metrics.extra.claude_code` |
| `attachment` `queued_command`                                                                                      | `UserStep` with that attachment's `origin` (a prompt typed mid-turn, or a peer message)                                                                                                                                                                                                               |
| any other `attachment` (`hook_additional_context`, `hook_success`, …)                                              | `SystemStep`, the attachment in `extra.claude_code.attachment`                                                                                                                                                                                                                                        |
| `system` (`stop_hook_summary`, `turn_duration`, `compact_boundary`, …)                                             | `SystemStep`, the entry in `extra.claude_code.system`                                                                                                                                                                                                                                                 |
| `derived-from`                                                                                                     | `Trajectory.extra.claude_code.derived_from`; `chain()` follows it                                                                                                                                                                                                                                     |
| `ai-title`, `custom-title`, `summary`, `pr-link`                                                                   | `Trajectory.extra.claude_code`                                                                                                                                                                                                                                                                        |
| `isSidechain` row in a main transcript                                                                             | skipped, counted as `sidechain_entry`                                                                                                                                                                                                                                                                 |
| bookkeeping (`api-request`, `data-flow-records`, `permission-mode`, `queue-operation`, `file-history-snapshot`, …) | skipped, counted by type as `unmapped_entry`                                                                                                                                                                                                                                                          |

Every step keeps `extra.claude_code` with `uuid`, `parent_uuid`, `timestamp`,
`cwd`, `entrypoint` and `prompt_id`, so a consumer can join back to the raw line.

## Codex rollout line → ATIF

| Line                                                                                                                    | Becomes                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session_meta` (first per file)                                                                                         | the thread's version, cwd, branch, source, originator and subagent fields; its `subagent_history_start_ordinal` marks the lines before it as copied context                                                                                        |
| `turn_context`                                                                                                          | ends the agent step; its `model` and `effort` hold for the next agent steps                                                                                                                                                                        |
| `response_item` `message` `assistant`, `reasoning`, a tool call                                                         | an agent step (one per model response): message, reasoning, `tool_calls`, each with its own line's time                                                                                                                                            |
| tool call output                                                                                                        | a result on the step that issued the call, `is_error` from the exec events or the output's exit-code header, `duration_ms`, `timestamp` (the output line's time); with no call, a system step whose result names the call in `orphan_tool_call_id` |
| `message` `user` typed (`user.text`, `user.image`)                                                                      | a user step, `extra.codex {role, content_item_kinds}`                                                                                                                                                                                              |
| `message` `user` with a kept kind (`multi_agent.*`, `shell.user_command`), `agent_message`, `inter_agent_communication` | a user step with `extra.codex.origin_kind`                                                                                                                                                                                                         |
| `message` `user` generated (`user.heartbeat`, …)                                                                        | a system step with `extra.codex`; it ends the agent step as a prompt does                                                                                                                                                                          |
| `message` `user` context (AGENTS.md, environment, skills, …), `developer`, `system`                                     | a system step with `extra.codex {role, content_item_kinds}`                                                                                                                                                                                        |
| `compacted`                                                                                                             | a user step marked `extra.codex.is_compact_summary`                                                                                                                                                                                                |
| `event_msg` `task_started`, `task_complete`                                                                             | end the agent step                                                                                                                                                                                                                                 |
| `event_msg` `turn_aborted`                                                                                              | ends the agent step; a system step with `extra.codex.event_msg`                                                                                                                                                                                    |
| `token_count`, `token_usage_record`                                                                                     | the agent step's `metrics` (one per new total; a usage record wins over its `token_count`)                                                                                                                                                         |
| `exec_command_end`, `patch_apply_end`, `item_completed`, `collab_agent_spawn_end`                                       | failure, duration and spawn facts for the results and the subagent links                                                                                                                                                                           |
| any other line                                                                                                          | a counted `unmapped_entry` diagnostic; a line that is not JSON with a type and a payload is `invalid_json_line` or `partial_last_line`                                                                                                             |

Every key the Codex adapter adds to an ATIF `extra` is under `extra.codex`
([ADR 0013](./docs/adr/0013-every-store-and-adapter-gives-the-same-facts-so-a-consumer-needs-no-agent-name.md));
a key is absent when the rollout does not give it, except the ones marked null,
`is_error` (false) and a token count (0, and `total_tokens` the sum of the input and
output tokens):

| `extra.codex` of            | Keys                                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| the root trajectory         | `cwd`, `gitBranch`, `title`, `originator`, `source` (null when unknown), `forked_from_id`, `malformed_line_count`                                 |
| a subagent trajectory       | `agent_id`; `agent_nickname`, `agent_role`, `agent_path`, `parent_thread_id`, `spawn_depth`, `source` (null when unknown); `malformed_line_count` |
| a user step                 | `role`, `content_item_kinds`, `origin_kind`, `is_compact_summary`, `reverted`                                                                     |
| an agent step               | `message_ids`, `phases`, `encrypted_reasoning`, `usage_only`, `reverted`                                                                          |
| a system step               | `role`, `content_item_kinds`, `event_msg`, `reverted`                                                                                             |
| a tool call                 | `timestamp`, `namespace`, `status` (a web search)                                                                                                 |
| an observation result       | `is_error`, `duration_ms`, `timestamp`, `orphan_tool_call_id`                                                                                     |
| a `subagent_trajectory_ref` | `agent_nickname`, `agent_role` (null when unknown)                                                                                                |
| a step's `metrics`          | `cache_creation_input_tokens`, `reasoning_output_tokens`, `total_tokens`, `response_id`                                                           |
| `final_metrics`             | `total_cache_creation_tokens`; on the root also `includes_subagent_trajectories`, `total_steps_including_subagents`                               |

`reverted` marks a step that a later revert replaced.

## Errors

- `SessionReadError`: the transcript or rollout is missing or cannot be read or
  decoded. It has one class because the caller's next step is the same either
  way: a hook does not fire, and a miner logs and skips.
- A consumer that keeps one list of diagnostics gives a `SessionReadError` the
  code `unreadable_session`; no read returns that code itself.
- A bad line never throws; it becomes a `Diagnostic`. The last line is often
  half-written while the agent runs.

## The same concepts in other systems

| System                           | Their word                                                                | Ours                                                                           |
| -------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Harbor ATIF v1.8                 | `Trajectory`, `Step`, `subagent_trajectories`, `continued_trajectory_ref` | same (the port)                                                                |
| Google ADK (Go)                  | `session.Session` holds `Event`s                                          | `ClaudeCodeSession` is the stored session; the trajectory is what is read back |
| Microsoft Agent Framework (.NET) | `AgentSession` + `ChatHistoryProvider`                                    | the same split                                                                 |
| Claude Agent SDK                 | `listSessions`, `getSessionMessages`, `listSubagents`                     | `ClaudeCodeStore.sessions`, `ClaudeCodeAdapter.read`                           |
| Codex app-server                 | thread → turn → item; rollout files                                       | `CodexThread` → `Trajectory`                                                   |
| `@letta-ai/trajectory`           | `listTrajectories`, `normalizeTranscript`                                 | `Store.sessions`, `Adapter.read`                                               |
| franken-agent-detection (Rust)   | `Connector` trait, `NormalizedConversation`                               | `Adapter`, `Trajectory`                                                        |

## Why not an npm package

| Package                                | Why it fails                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@alwaysmeticulous/agent-traces` 3.2.0 | Used for Codex until 2026-12-04, then replaced by our own Codex adapter (ADR 0003 status). Its Claude converter reads only `user` and `assistant` lines, with no extension points; its Codex converter merges an interrupt into a plain turn boundary, reads a heartbeat as a typed prompt and drops `content_item_kinds`. Its output is ATIF v1.7. |
| `@letta-ai/trajectory` 0.4.4           | Closed set of sources, a closed schema with no extra slot, and its own format rather than ATIF.                                                                                                                                                                                                                                                     |
| `atifact` 0.16.0                       | Reads `claude -p` stream-json only, not stored sessions.                                                                                                                                                                                                                                                                                            |
| `@kontourai/thread` 0.7.0              | Its own format, and young.                                                                                                                                                                                                                                                                                                                          |
| `@anthropic-ai/claude-agent-sdk`       | Claude only; one reader per agent was rejected. Its messages drop attachments and system rows; its raw store API is alpha.                                                                                                                                                                                                                          |
| franken-agent-detection (crate)        | Rust only, and it also drops attachments, system rows and `toolUseResult`.                                                                                                                                                                                                                                                                          |

## Who uses what

| Consumer                                                                                      | Uses                                                                                                                                                   |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| agent-plugin `apps/coding/hooks/compile-guard`                                                | `new ClaudeCodeSession(path)`, `read({ subagents: false })`, agent `tool_calls`                                                                        |
| agent-plugin `apps/personal/hooks/ezzs-way-of-coding` stop and verification rules             | `read`, user steps by origin, system steps (`stop_hook_summary`), last agent message, subagent transcript                                              |
| deepagents `experimental/coding-agent-reminders`                                              | `read`, user steps by origin, `hook_additional_context` system steps                                                                                   |
| agent-plugin housekeeping `close-check` / `records-check`                                     | `ClaudeCodeStore.chain` segments read with `{ run }`, `facts.toolCalls` (with `resultTimestamp`), `facts.answers` and `walkSteps` for each call's cwd  |
| agent-plugin update-docs evidence                                                             | `sessions({ since })`, `sessionInfo` `cwd`, typed prompts, agent text and tool calls                                                                   |
| agent-backlog `packages/coding-agent-sessions` (elt source, #9067)                            | `sessions({ since })`, `sessionInfo` `cwd` and `headless` of each changed session (#9411), `read`, `walkSteps`, `facts.toolCalls`, `facts.toolDenials` |
| agent-plugin `apps/coding/mods/e2e.py` (Python)                                               | the `trajectory read claude-code` bin                                                                                                                  |
| later: context-compiler sessions connector (#2400), rollover resume (#6075), night-run miners | `sessions({ since })`, `read`                                                                                                                          |
