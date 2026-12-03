# Our Claude Code adapter reads the raw JSONL, and meticulous converts Codex

Status: ruled by Ezz on 2026-11-27 (deepagents #6107). Amended on 2026-11-27 while building: `CodexThread` carries its `subagents` (every thread under it, flat), which `CodexStore.threads()` groups from each rollout's `session_meta` with meticulous's own rule (`parentIdOf`, `findRootId`, `compareRollouts`); `CodexAdapter` hands them to `convertCodexSession`, which links each to the call that spawned it (`collab_agent_spawn_end`). meticulous's v1.7 steps map onto this package's union field by field, and an image whose media type ATIF does not name becomes a text part that names it. Amended on 2026-12-03 (#7126, ADR 0012): meticulous drops an interrupted turn (`turn_aborted` becomes a plain turn boundary, its marker becomes context; 3.2.0 and 3.16.0 alike), so `CodexAdapter` reads each `turn_aborted` event from the rollout text it already holds and inserts it as a system step at its time. Reversed by Ezz on 2026-12-04 ("codex should be our own, same as Claude"; #7154): meticulous hid Codex facts twice, an interrupt merged into a plain turn boundary (#7126) and a heartbeat read as a typed prompt with `content_item_kinds` dropped (#7154). `CodexAdapter` now reads the raw rollout lines itself under ADR 0004's rule, and the dependency is gone. Its agent steps, tool pairing, errors and metrics keep meticulous 3.2.0's rules (spec: ~/.claude/plans/codex-adapter-meticulous-spec.md). A golden diff over 593 real threads against 7.104.0 matched everything except the planned differences: injected and developer messages kept as system steps (25,349), heartbeats as system steps (502), interrupts at their own line (311), `content_item_kinds` kept on typed prompts, no 256 KB truncation, orphan outputs keep their flags, unused lines counted as diagnostics, subagents sorted by thread id.

## Context

`@alwaysmeticulous/agent-traces` 3.2.0 (ISC, no dependencies, pure functions on text) converts Claude Code and Codex to ATIF. A read of its source and a probe on a real session found that its Claude converter builds steps only from `user` and `assistant` lines:

- **G1:** it drops `queued_command` attachments. The probe lost a typed mid-turn prompt.
- **G2:** it drops `system` rows: `stop_hook_summary`, `turn_duration`, `compact_boundary`.
- **G3:** it drops every other attachment, including `hook_additional_context`.
- **G4:** it ignores `toolUseResult`.
- **G5:** it does not follow `/clear` `derived-from` chains.
- **G6:** it ignores `parentUuid` and `isSidechain`.
- **G7:** it has no origin model beyond `extra.origin_kind`.

It has no extension points. The hooks and miners need G1 to G5.

Its Codex converter reads `session_meta`, `turn_context`, `response_item`, `event_msg`, `token_usage_record`, `compacted` and `inter_agent_communication`. It tells typed prompts from injected context, and it links subagent threads.

## Considered options

- **meticulous for Claude, plus a second pass that re-reads the dropped lines and merges them.** Rejected: two parsers of one file, merged by position.
- **Our own adapter for both agents.** Rejected for now: meticulous's Codex mapping is good, and Codex is history only (agent-plugin dropped it on 2026-11-27).
- **Our own Claude adapter at full fidelity, with meticulous's `convertCodexSession` wrapped for Codex.** This option was selected.

## Decision

- `ClaudeCodeAdapter` reads the JSONL itself, as ADR 0004 maps it.
- `CodexAdapter` decodes `.jsonl.zst` with `node:zlib` `zstdDecompressSync`, calls `convertCodexSession`, and sets `schema_version` to `ATIF-v1.8`. v1.8 only adds audio content parts, so a v1.7 document is valid v1.8.
- meticulous is pinned to an exact version, because its repo is a mirror of a private one with thin converter tests.

## Consequences

- The Claude format knowledge lives in one file of this package.
- A meticulous release is read and probed before its pin moves.
