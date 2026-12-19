# Stores list sessions as an async iterator that the caller pulls

Status: ruled by Ezz on 2026-11-27 (deepagents #6107). Amended on 2026-11-27 while building: `read()` reads the transcript whole and splits it into lines instead of streaming it. The measurement above has whole-file reads at 3.7 s and streamed `readline` at 3.9 s, and a trajectory is returned whole either way. Listing (`sessions()`) still walks the folders lazily and reads no transcript content. Amended again on 2026-11-27 (agent-plugin #6100 P6): `ClaudeCodeStore.sessions()` yields `ClaudeCodeSessionInfo { session, cwd }`, the first `cwd` of each transcript's first 64 KB, as the Claude Agent SDK 0.3.331 `listSessions` returns `SDKSessionInfo` with `cwd` from a 64 KB head read. update-docs finds the repos sessions ran in from the first `cwd` of all 18,769 transcripts (7.2 GB) on Ezz's Mac: a head read of 219 sessions takes 219 ms, a full `read()` 8,758 ms. Over all 18,768 real transcripts the listing gives the same `cwd` as update-docs' own chunked reader for 18,767, in 32 s; the one other records its first `cwd` at byte 90,557, and 86 other sessions of its project give the same folder. A transcript the process cannot open is still listed, with no `cwd`. Amended on 2026-12-03 (#7142): the same head read gives `entrypoint` too (`sdk-cli` is a headless run), and `CodexThread` carries its `session_meta` `source` (a `codex exec` run is `exec`) and `originator`, which `threads()` already read; over 3 days, 145 `sdk-cli` and 87 `cli` sessions match a raw read of the heads. Amended by [ADR 0013](./0013-every-store-and-adapter-gives-the-same-facts-so-a-consumer-needs-no-agent-name.md) on 2026-12-04: every store implements `Store`, whose `sessions({ since })` yields a `Listing` with `id`, `cwd`, `headless` and `changed`; `ClaudeCodeSessionInfo` is that listing, and `CodexStore.sessions()` gives Codex's beside `threads()`.

Status 2026-12-19 (deepagents #9077 and #9089, accepted by Ezz from the paper [`docs/research/trajectory-listing-split-2026-12/README.md`](../../../../docs/research/trajectory-listing-split-2026-12/README.md)): the 2026-11-27 amendment that gave the listing each transcript's first `cwd` from a 64 KB head read, and the 2026-12-03 one that added `entrypoint`, are reversed. Listing (`sessions()`) reads no transcript content again, as this ADR first decided: a `Listing` is the change index `{ session, id, changed }`, and `ClaudeCodeSessionInfo` is removed. A head read of every transcript on each listing cost 3,432 ms on the first pass and 1,419 ms on the next over 19,930 sessions, against about 110 ms for a walk with `stat` only, and agent-backlog lists every session on each 60-second poll. Where a session ran and whether a person ran it move to `Store.sessionInfo(listing)`, which reads one session and which a caller asks for only for the sessions it needs ([ADR 0013](./0013-every-store-and-adapter-gives-the-same-facts-so-a-consumer-needs-no-agent-name.md), amended the same day). Claude Code's reader reads the transcript line by line until it has both facts, so the 64 KB limit and the transcript whose first `cwd` lies at byte 90,557 no longer make a state of their own.

## Context

The leaders list sessions three ways:

| Leader           | Shape                                             |
| ---------------- | ------------------------------------------------- |
| franken          | push: `scan_with_callback(ctx, on_conversation)`  |
| letta            | paged pull: `listTrajectories({ cursor, limit })` |
| Claude Agent SDK | paged pull: `listSessions({ limit, offset })`     |
| meticulous       | whole arrays: `findTraceSessions`                 |

Measured on 2026-11-27 over 24 h of real transcripts (835 files, 311k entries, warm cache):

| Reading              | Time                                         |
| -------------------- | -------------------------------------------- |
| Whole-file read      | 3.7 s (and 350 MB of memory on the cold run) |
| Pulled `readline`    | 3.9 s (156 MB)                               |
| Pushed stream events | 5.6 s                                        |
| franken push (Rust)  | 1.1 GB in 8.1 s, with conversion             |

JSON parsing dominates, so the shape does not decide speed.

## Decision

- `sessions({ since })` and `threads({ since })` return `AsyncIterable`. They yield newest first and walk the folder lazily.
- `read()` streams the file line by line and returns the whole trajectory.

## Consequences

- A miner can `break` early, and memory stays at one session.
- A caller that wants pages or a cursor (the #2400 warehouse wants a byte offset per file) builds it on top.
- A byte-offset incremental read is "later".
