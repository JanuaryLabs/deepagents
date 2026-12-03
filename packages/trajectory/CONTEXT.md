# Trajectory: glossary

> Built and released on 2026-11-27 (first release 7.53.0); the design was ruled the same day.

- **Trajectory**: the ordered record of one agent run, read back from storage, in ATIF v1.8. It holds steps, an agent, final metrics, embedded subagent trajectories and `extra`. (Sutton & Barto ch. 3; Harbor RFC 0001.)
- **Step**: one entry of a trajectory. Its `source` is `user`, `agent` or `system`. Only an agent step carries a model name, reasoning, tool calls and metrics.
- **Session**: what an agent stores for one run, before it is read. In Claude Code that is one transcript file plus its subagent files; in Codex, one or more rollout files of one thread.
- **Transcript**: Claude Code's JSONL file of one session (`projects/<project>/<session-id>.jsonl`).
- **Rollout**: Codex's JSONL file of one thread (`sessions/YYYY/MM/DD/rollout-*.jsonl[.zst]`).
- **Store**: an agent's folder of sessions, opened at a root path the caller gives (`~/.claude`, `~/.codex`).
- **Adapter**: the code that turns one located session of one agent into one trajectory. It is the package's port; an agent the package does not cover gets an adapter of its own.
- **Subagent trajectory**: a run that the session's agent started, embedded in `subagent_trajectories` and referenced from the tool result that started it.
- **Chain**: the segments of one Claude Code session across `/clear`. Each new transcript names the old one in a `derived-from` entry. The segments share one `session_id` and link by `continued_trajectory_ref`.
- **Origin**: who wrote a user step, from Claude Code's `origin.kind`: `human` (typed), `peer` (another session), `task-notification`, `coordinator` (a hand-back), and so on. It lives in `extra.claude_code.origin`.
- **Typed prompt**: a user step whose origin is `human`. It includes a prompt typed mid-turn (a `queued_command` attachment). `claudeCodePrompts()` gives what the user typed in three forms: typed text (its `<pasted_content>` blocks apart), a slash command and a `!` bash command; a command row has no origin when the command is built in. In Codex, a typed prompt is a user message whose `content_item_kinds` hold `user.text` or `user.image`; `codexPrompts()` lists them.
- **Injected context**: text the harness adds rather than a person: `isMeta` entries with no `origin`, such as skill bodies and command expansions, and attachments such as `hook_additional_context`. These are system steps. An `isMeta` entry that carries an `origin` (a peer message) is a user step. In Codex: developer and system messages, and user messages Codex generates or injects (`user.heartbeat`, AGENTS.md, environment context); they are system steps with `extra.codex`.
- **Interrupt**: the user stopped the agent (Esc). Claude Code writes a fixed user row with no origin, `[Request interrupted by user]` or `… for tool use]`; Codex writes a `turn_aborted` event with its reason.
- **Tool denial**: a tool call Claude Code refused: a result with a `toolDenialKind`. A hook denial has a `permissionDecision` whose `reasonType` is `hook`; a permission denial comes from a mode, a settings rule, the auto mode classifier or the user.
- **Loaded skill**: a skill whose body the agent put into the session: in Claude Code after a `Skill` call or a typed `/name`, in Codex when the user names `$name`. `claudeCodeLoadedSkills()` and `codexLoadedSkills()` list them at the step that holds the body.
- **Diagnostic**: a counted, non-fatal note about a line the adapter could not map (a bad or partial line, bookkeeping, a sidechain row, an orphan result), or about a memory file or row that does not parse.
- **Memory**: what an agent keeps between sessions so that a later session can use it (ADR 0011). It is state on disk; transcripts and rollouts hold only a partial log of its changes.
- **Memory folder**: one Claude Code auto-memory folder: `*.md` memory files with YAML frontmatter and a `MEMORY.md` index. By default `projects/<project>/memory/` under the store's root; `autoMemoryDirectory` can move it anywhere.
- **Memory index**: a memory folder's `MEMORY.md`, one line per memory. Claude Code loads its first 200 lines and 25,000 characters into each session.
- **Memory bank**: one version (v1 or v2) of Codex memory: a sqlite database with one record per thread, plus the folder of files Codex writes from it (`rollout_summaries/`, `MEMORY.md`, `memory_summary.md`).
- **Memory summary** and **handbook**: a memory bank's two model-written files: `memory_summary.md`, which Codex puts into each session, and `MEMORY.md`, which v1 requires and v2 may not have.
- **Memory activity**: what one trajectory did to a memory folder's files: a read (a `Read` call), a recall (a `relevant_memories` attachment put the memory in context with no tool call), or a write (created, updated, edited) with the text before and after.
- **Memory citation**: a Codex agent message's note that it used lines of a memory file (`memory_citation`). It is Codex's record of a memory read.
- **Origin session**: the session that created a memory: Claude Code's `metadata.originSessionId`, Codex's `thread_id`.
