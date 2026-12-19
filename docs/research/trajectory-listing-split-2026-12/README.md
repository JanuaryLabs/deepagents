# How should @deepagents/trajectory split a session listing from its summary? (#9077, #9089)

Verdict: `Store.sessions({ since })` lists only the change index, `{ session, id, changed }`, as ADR 0008 first decided ("listing reads no transcript content"). The summary facts move to a new store fact, `Store.sessionInfo(listing)`, which reads one session: `{ cwd?, headless? }`. A caller asks for the summary only for the sessions it needs. The run chain stays with `ClaudeCodeStore.chain()`: a session's `continuedBy` is recorded in its successor's transcript, not in its own, so it is no fact of one session. Every leader that keeps both jobs splits them the same way.

Status: accepted by Ezz on 2026-12-19 ("Build it"). Ezz, 2026-12-19: "Split; paper first", and "our design should be composable, extensible and pluggable".

Inputs: the research report of 2026-12-19 (leaders, the seven production callers, Codex's store), and a probe of the published 7.122.3 on devbox.

## The problem as a consumer meets it

agent-backlog's Claude Code source (`packages/coding-agent-sessions/src/coding-agent-sessions-source.ts:89`) lists every session on each 60-second poll and diffs the list against its snapshot by `changed`. Each listing reads up to 64 KB of each transcript to find `cwd` and `entrypoint` (`claude-code/store.ts:112`, `head()`).

| devbox, 19,930 sessions | `sessions({ since: new Date(0) })` | A walk with `stat` only |
| ----------------------- | ---------------------------------- | ----------------------- |
| First pass              | 3,432 ms                           | 105 ms                  |
| Next pass               | 1,419 ms                           | 116 ms                  |

The source reads `cwd` and `headless` only in `sessions-stream.ts:67-72`, for the sessions that changed, after it has read each one whole. The cost buys nothing for it, and it grows with each session. #9089 asked to put more facts on the listing (`entrypoint`, the run chain), and the run chain can need a read of whole files.

`Listing` does two jobs:

- a **change index** for a poller: which sessions exist and when each changed. It must be cheap, because it runs on every poll;
- a **summary** for a viewer: where a session ran, and whether a person was at the keyboard. It needs the content.

It also holds two illegal states:

- `cwd: undefined` means one of four facts: the transcript is gone, it cannot be read, its first `cwd` is past 64 KB (ADR 0008 measured one at byte 90,557), or it records none;
- an unknown entrypoint (Claude Code) or source (Codex) gives `headless: false`, so "unknown" reads as "a person was at the keyboard".

## How the leaders do it

| Leader                                | List                                                                          | Per item                                                                             |
| ------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Claude Agent SDK, `SessionStore` port | `listSessions(projectKey)`: `{ sessionId, mtime }[]`                          | `load(key)`; an optional `listSessionSummaries` that the writer folds on each append |
| Claude Agent SDK, local files         | `listSessions()`: `SDKSessionInfo[]`, with a head and tail read of every file | `getSessionInfo(id)`: the same info, "only reads the single session file"            |
| Codex `ThreadStore`                   | `list_threads`: summaries from a state database kept on write                 | `read_thread`: the summary, and the history only with `include_history`              |
| S3                                    | `ListObjectsV2`: key, last modified, ETag, size                               | `HeadObject`, `GetObjectAttributes` with the attributes the caller names             |
| Airbyte file-based CDK                | `get_matching_files`: `RemoteFile { uri, last_modified }`                     | `open_file`, only for the files the cursor selects                                   |
| Go `io/fs`                            | `ReadDir`: `DirEntry` (name, type)                                            | `DirEntry.Info()`, only when the caller wants it                                     |

The list gives identity and a change time. Content facts come from a call for one item, or from a summary that the writer keeps up to date. This package only reads files that another program writes, so it cannot keep a summary on write. The SDK's local-file `listSessions` is the one exception, and ADR 0008's amendment copied it. The SDK's own pluggable `SessionStore` port does not repeat it.

## Proposed API

```ts
export interface Store<Session> {
  readonly adapter: Adapter<Session>;
  /** Each session changed at or after `since`, newest first; it reads no session content. */
  sessions(options: { since: Date }): AsyncIterable<Listing<Session>>;
  /**
   * Where one session ran and whether a person was at the keyboard, from
   * the session's own record. It throws the file system's error when the
   * session is gone or cannot be read.
   */
  sessionInfo(listing: Listing<Session>): Promise<SessionInfo>;
  memoryWrites(
    listing: Listing<Session>,
    trajectory: Trajectory,
  ): Promise<MemoryWrites>;
  persistedOutputs(
    listing: Listing<Session>,
    trajectory: Trajectory,
  ): Promise<PersistedOutputs>;
}

/** A session in a store's change index. */
export interface Listing<Session> {
  readonly session: Session;
  /** The Claude Code session id, the Codex root thread id. */
  readonly id: string;
  /** The newest file time of the session's files. */
  readonly changed: Date;
}

/** What one session records about where and how it ran. */
export interface SessionInfo {
  /** The folder the session ran in; absent when its record names none. */
  readonly cwd?: string;
  /**
   * No person at the keyboard (Claude Code `entrypoint: 'sdk-cli'`, Codex
   * `source: 'exec'`); absent when the record does not say how it started.
   */
  readonly headless?: boolean;
}
```

- **Pluggable.** `sessionInfo` is a store fact, beside `memoryWrites` and `persistedOutputs` (ADR 0013, decision 3): only the store knows where a session's files are. Each store plugs in its own reader. A host-written store must add it, which is the cost ADR 0013 names for each store fact.
- **Composable.** A caller composes the two calls: the index for every session, and the summary only for the ones it needs. A poller never pays for the summary.
- **Extensible.** A new summary fact is a new optional field of `SessionInfo`. The index does not change. Google AIP-157 has the same rule: a view may gain fields, never lose them.
- **No illegal state.** `cwd` is absent only when the record names none. The Claude Code reader reads lines until it finds both facts, or until the file ends, so the 64 KB limit and its "past the limit" state go away. A gone or unreadable session throws the file system's error, as `read()` does (EAFP: the caller just listed it). `headless` is absent when the record does not say, so an unknown launcher no longer reads as a person.
- **Zero-consumer test:** passes. "Where a session ran, and whether a person ran it" is a fact of the session, the same one the SDK's `getSessionInfo` gives.
- `ClaudeCodeSessionInfo` (the listing with `entrypoint`) is removed. The raw `entrypoint` stays in ATIF's `extra.claude_code` for a caller that needs the agent's own word.

### The run chain stays with `chain()`

#9089 asked for `run: { id, continuedBy? }` on the listing. A session's `continuedBy` names its successor, and only the successor's transcript records that link (`claude-code/store.ts:219-258`). A listing, or a summary of one session, would need to scan the other transcripts of the project to know it. That is #9077's cost again. `ClaudeCodeStore.chain(session)` already gives each segment its run, and `read(session, { run })` takes it. #9089's run part is closed by this paper. Its `entrypoint` part becomes `SessionInfo.headless`.

## Callers before and after

| Caller                                                                                   | Reads today                                                           | After                                                                           |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| agent-backlog `coding-agent-sessions-source.ts:89` (every 60 s)                          | `id`, `changed`, `session`                                            | Unchanged. The poll becomes a `stat` walk.                                      |
| agent-backlog `streams/sessions-stream.ts:67-72`                                         | `cwd`, `headless` of changed sessions, after a whole read             | `await store.sessionInfo(listing)` once per changed session.                    |
| agent-backlog `steps-stream.ts`, `tool-calls-stream.ts`, `instant.ts`                    | `id`                                                                  | Unchanged.                                                                      |
| agent-backlog `apps/eval/dataset/.../agent-searches.ts:90`                               | `session`, `id`                                                       | Unchanged.                                                                      |
| agent-plugin housekeeping `close-check.mjs:639, :762`                                    | `cwd` of the few sessions that name an item, after reading their text | `sessionInfo` for the matched sessions only.                                    |
| agent-plugin update-docs `consumer-repos.ts:38-44`                                       | `cwd` of every session                                                | `sessionInfo` for each entry: the same reads as today, now visible in the code. |
| agent-plugin update-docs `transcripts.ts:97-101`                                         | `cwd` of every session, to filter before reading                      | `sessionInfo` for each entry, then the same filter.                             |
| agent-plugin memory-curator `eval/freeze.ts:80`                                          | `session`                                                             | Unchanged.                                                                      |
| neveragain signals `signal-reader.ts:110-115` (found by the record review of this paper) | `cwd`, `!headless` of every listed session, to filter before reading  | `sessionInfo` for each listed session, then the same filter (neveragain #9413). |

Four callers do not change. Two read the summary only for the sessions they read anyway. update-docs and neveragain's signals make the summary call that the listing makes today, so their cost does not change.

## Codex

`CodexStore` must read each rollout's first line (`session_meta`) to group a subagent thread under its parent (`codex/store.ts:120-134`), so its index cannot be free of content. `cwd` and `source` come with that read. Its `sessionInfo` gives them from the `session_meta` line of the root rollout, so the Codex index costs what it costs today.

## Considered options

- **The store remembers each head (option A).** Rejected by Ezz on 2026-12-19. It hides the cost and keeps two jobs in one type.
- **`Listing.cwd` and `headless` read lazily (async getters).** Every consumer of the port changes, and the index still carries summary facts.
- **A view on `sessions()` (`view: 'index' | 'summary'`, AIP-157).** It keeps one call, but the type of the result depends on an option. Unless the type narrows by the view, the fields "absent unless asked" are a new illegal state.
- **`cwd` and `headless` as `Facts` readers over a trajectory.** The facts are in ATIF `extra` for both agents, but update-docs needs `cwd` without a whole read (ADR 0008 measured a head read at 219 ms against a whole read at 8,758 ms for 219 sessions). A trajectory reader alone forces that cost on it. Two readers of one fact are two places to keep the same knowledge.
- **The agent-backlog source passes `since` = its last pass.** The package keeps both jobs in one type, the first pass still pays, and each host must learn the same trick.

## Cost

- A breaking change of the `Store` port (no backward compatibility): `Listing` loses `cwd` and `headless`, `ClaudeCodeSessionInfo` is removed, and a host-written store must add `sessionInfo`.
- Four callers change, in agent-backlog and agent-plugin, each in its own repo after the release.
- ADR 0008 gets a status paragraph: its 2026-11-27 amendment is reversed, and the listing reads no content again. ADR 0013 decision 3 names the third store fact.

## Tests

Integration tests through `ClaudeCodeStore` and `CodexStore`:

1. A listing reads no transcript content: a transcript that is not valid JSON is listed with its id and change time.
2. `sessionInfo` gives the first `cwd` and `headless` of a transcript.
3. A `cwd` past 64 KB is found.
4. A transcript that records no `cwd` gives no `cwd`. A transcript with no entrypoint gives no `headless`.
5. A session deleted after its listing makes `sessionInfo` throw the file system's error (ENOENT).
6. `CodexStore.sessionInfo` gives the root rollout's `cwd`, and `headless` for `source: 'exec'`.
7. The devbox probe again: `sessions({ since: new Date(0) })` over the same 19,930 sessions, near the `stat` walk.

## After the owner's go

Amend ADR 0008 and ADR 0013. Build it in one commit with the tests above (`remove-code` for `ClaudeCodeSessionInfo`, `head()`'s 64 KB limit and the listing fields). Release, then file an item in agent-backlog and in agent-plugin for their callers, close #9077 with the probe, and close #9089: its run part is answered by `chain()`, and its entrypoint part by `SessionInfo.headless`.
