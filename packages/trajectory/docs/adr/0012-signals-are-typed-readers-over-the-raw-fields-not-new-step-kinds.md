# Signals are typed readers over the raw fields, not new step kinds

Status: decided on 2026-12-03 for #7125 and #7126, on Ezz's request through the neveragain session. Amended the same day by Ezz ("signals belong in neveragain not in here"; #7141): "signal" is neveragain's concept, so the package names each reader by what the file records and has no union over them. `claudeCodeSignals()` and `codexSignals()` are gone (7.103.0 only); in their place `claudeCodeInterrupts()`, `claudeCodeToolDenials()` (kind `hook` or `permission`), `claudeCodeAnswers()`, `claudeCodePrompts()` (typed, command, bash) and `codexInterrupts()`. Prompts: over 248 transcripts of 3 days, 775 typed, 61 commands and 44 bash commands, and 25 with pasted blocks, match the raw rows one for one. Codex records 1 user shell command in all its rollouts and no slash command, so it has no prompt reader. Amended again on 2026-12-04: `CodexAdapter` is our own (ADR 0003's status), so a `turn_aborted` event is a system step at its own line, and `codexPrompts()` reads typed Codex prompts (#7154): 11,623 over 593 threads, equal to the raw `user.text`/`user.image` messages. Amended by [ADR 0013](./0013-every-store-and-adapter-gives-the-same-facts-so-a-consumer-needs-no-agent-name.md) on 2026-12-04: each adapter's `facts` gives the same facts in types that name no agent, mapped from these readers, which stay. Amended on 2026-12-25 (#9674, ADR 0013): `claudeCodeToolDenials()` gives the common kinds (`refused`, `interrupted`, `cancelled`, `unrecognized`), and `ClaudeCodeToolDenialKind` is gone; a kind the CLI adds later is `unrecognized` with its word in `recorded`.

## Context

A signal is a mark in a session that the user or the harness steered the agent: an interrupt, a refused tool call, an AskUserQuestion answer. Six or more scripts found them with their own regexes over the result text (`failures.ts`, `mine_push_asks.py`, `extract-user-messages.mjs` and others), and neveragain's first package needs them typed.

Claude Code 2.1.335 writes most of them as fields beside the result, and the adapter dropped those fields:

- `toolDenialKind`: `permission-rule`, `user-rejected`, `automode-blocked`, `automode-unavailable`, `cancelled`, `interrupted`.
- `permissionDecision`: `source`, `reasonType`, `reasonCode` (`hook:PreToolUse`, `mode:dontAsk`, `rule:userSettings`, `classifier:auto-mode`), `ruleSource`, `classifierCategory`. It is also written on accepted calls.
- An interrupt is a user row with no origin and one of two fixed texts, `[Request interrupted by user]` and `[Request interrupted by user for tool use]` (CLI constants). `rowSource` and `interruptedMessageId` are missing on some rows.

In Codex, meticulous maps `turn_aborted` to the same turn boundary as `task_complete` and classifies the `<turn_aborted>` marker (`generic.turn_aborted`) as context, so an interrupted turn left no step. 3.16.0 does the same.

## Considered options

- **New ATIF step kinds.** Rejected: `Step` is Harbor's union (ADR 0002); a new source would not be ATIF.
- **Typed objects written into `extra`.** Rejected: `extra` is `Record<string, unknown>`, so a consumer still narrows by hand.
- **Raw fields kept in `extra`, and one typed reader per agent over the trajectory, as `ClaudeCodeMemoryFolder.activity()` reads memory activity.** This option was selected.

## Decision

- The Claude Code adapter keeps `tool_denial_kind` and `permission_decision` in each result's `extra.claude_code` (ADR 0004: nothing dropped without a count).
- `claudeCodeSignals(trajectory)` returns `interrupt`, `hook_refusal`, `denial` and `answer` signals, each with its `trajectoryId` and `stepId`. A refusal whose decision has `reasonType: 'hook'` is a `hook_refusal`; every other `toolDenialKind` is a `denial` with Claude Code's kind and decision as written.
- The Codex adapter puts each `turn_aborted` event back as a system step at its time, with the event in `extra.codex.event_msg`, and numbers the steps again. A thread or subagent that holds only an aborted turn reads as that one step. `codexSignals(trajectory)` returns an `interrupt` with Codex's `reason`.
- Claude Code and Codex add values over time, so `ClaudeCodeToolDenialKind` and `CodexTurnAbortReason` are open unions (`| (string & {})`).
- A signal type common to both agents is neveragain's, not this package's.

## Consequences

- Measured on 2026-12-03: 391 refused calls, 57 interrupts and 528 answers over 213 Claude Code transcripts match the raw fields one for one; 311 Codex interrupts over 593 threads match the 311 `turn_aborted` events.
- When meticulous keeps `turn_aborted` itself, the Codex mapping goes (ADR 0003).
- agent-plugin's `failures.ts` reads a PostToolBatch hook payload, not a transcript, so it keeps its prefix match.
