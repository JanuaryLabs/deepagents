# The package also reads the memory that agents keep between sessions

Status: ruled by Ezz on 2026-12-03. Amends ADR 0001, which scoped the package to sessions.

## Context

Claude Code and Codex keep memory between sessions, and each memory record links to sessions:

- Claude Code keeps one fact per Markdown file with YAML frontmatter, in `projects/<project>/memory/` under its config folder, or in the folder that `autoMemoryDirectory` or `CLAUDE_COWORK_MEMORY_PATH_OVERRIDE` names. On every `Write` to a memory file, the CLI stamps `metadata.node_type`, `metadata.originSessionId` and `metadata.modified` (CLI 2.1.335, `stampNewMemoryContent`; the tool result carries `memdirStamped`).
- Codex keeps one record per thread in sqlite `stage1_outputs` (`memories_1.sqlite` for v1, `memories_v2_1.sqlite` for v2). `rollout_summaries/*.md` and `raw_memories.md` are views rebuilt from the database. `MEMORY.md` and `memory_summary.md` are written by Codex's consolidation agent (openai/codex ec746e03).
- Both record reads: Claude Code through `Read` calls (and a `relevant_memories` attachment, gated off on the maintainer's Mac), Codex through `memory_citation` entries on agent messages, which meticulous drops.

memory-curator (agent-plugin `skills/memory-curator/memory/corpus/repository.ts`) parses Claude Code memory by hand with a line parser. That is the package call site the deepagents rule "cite a package call site" asks for. Ezz ruled the scope on 2026-12-03.

## Considered options

- **Keep memory in memory-curator.** Rejected: memory and sessions point to each other, and the joins need both readers.
- **Rebuild memory from the tool calls in transcripts.** Rejected. Probed on 2026-12-03 over 2,717 memory files:
  - 664 rebuild from the stamped tool results;
  - 1,206 have no tool result in any transcript;
  - 191 changed outside a tool between two tool calls;
  - transcripts are deleted after `cleanupPeriodDays` (default 30), and 811 of 2,379 `originSessionId`s name a deleted transcript;
  - Claude Code's background consolidation ("dream"), shell `rm` and scripts write outside tools, and Codex's memory jobs leave no rollout.
- **Put a list of memories on the `Trajectory`.** Rejected: ATIF has no such field, an adapter reads one located session (ADR 0006), and the list would go stale when a later session edits the file.
- **Memory as state, read beside sessions; activity derived from trajectories.** This option was selected.

## Decision

- The memory on disk (Claude Code files, Codex sqlite) is the state. Transcripts and rollouts are a partial log of it.
- A Claude Code memory folder and a Codex memory bank open at paths the caller gives (ADR 0005). `ClaudeCodeStore` and `CodexStore` offer the default places.
- Each agent has its own record type. A Codex record is a union on `version`, because a v2 record has no raw memory.
- Three relations:
  - **created by**: an id on the record (`originSessionId`, `threadId`) that the store resolves to a session;
  - **written by**: a Claude Code trajectory's `Write`/`Edit`/`MultiEdit` results, read from the stamped `toolUseResult`, never from the tool input;
  - **read by**: a Claude Code trajectory's `Read` calls and `relevant_memories` attachments; a Codex rollout's `memory_citation` entries.
- A file or row that does not parse is a diagnostic, never a record with empty fields (ADR 0009). On 2026-12-03, 40 of 2,717 Claude Code memory files failed a strict YAML parse; Claude Code's own parser (`Bun.YAML.parse`) rejects them too.
- The history of one memory across sessions is a full read of each session. Probed over 7 days: 233 sessions read in 22.1 s; a raw text prefilter took 8.9 s and kept 114 of them, so it saves nothing.

## Consequences

- The package reads sessions and the memory they read and write. Its name stays.
- Codex's memory format is a "version experiment" with no public docs. A change is ported on purpose, as an ATIF change is.
- Not in scope, and filed: the instruction files a session loads (`nested_memory`), and Claude Code team memory.
