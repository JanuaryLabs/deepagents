/** A subagent thread under a Codex thread. */
export interface CodexSubagentThread {
  readonly threadId: string;
  /** The thread's rollout files, the original first, then any a revert wrote. */
  readonly rolloutPaths: readonly string[];
}

/**
 * Codex's `SessionSource` as its `Display` writes it (openai/codex
 * `protocol.rs`): `exec` for `codex exec` and the SDKs, `vscode` for the
 * desktop app and the IDE, `cli` for the terminal UI, `subagent_<kind>` for
 * a thread another thread started. Codex adds sources over time, so any
 * other string can appear.
 */
export type CodexSessionSource =
  | 'cli'
  | 'vscode'
  | 'exec'
  | 'mcp'
  | 'subagent_thread_spawn'
  | 'subagent_review'
  | 'subagent_compact'
  | 'subagent_other'
  | (string & {});

/**
 * One Codex thread as its rollout files hold it: `<root>/sessions/…/rollout-*.jsonl[.zst]`
 * and `archived_sessions/`, with the threads it spawned. `CodexStore.threads()`
 * builds it from each rollout's `session_meta`.
 */
export class CodexThread {
  readonly threadId: string;
  /** The thread's rollout files, the original first, then any a revert wrote. */
  readonly rolloutPaths: readonly string[];
  /** Every thread under this one (subagents of subagents too), flat. */
  readonly subagents: readonly CodexSubagentThread[];
  /** How the thread ran, from its `session_meta`; undefined when its first line is no `session_meta`. */
  readonly source: CodexSessionSource | undefined;
  /** The client that wrote the thread (`codex_exec`, `codex_sdk_ts`, `Codex Desktop`, …), from its `session_meta`. */
  readonly originator: string | undefined;

  constructor(
    threadId: string,
    rolloutPaths: readonly string[],
    subagents: readonly CodexSubagentThread[] = [],
    meta: { source?: CodexSessionSource; originator?: string } = {},
  ) {
    this.threadId = threadId;
    this.rolloutPaths = rolloutPaths;
    this.subagents = subagents;
    this.source = meta.source;
    this.originator = meta.originator;
  }
}
