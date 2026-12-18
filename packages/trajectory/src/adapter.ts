import type { Trajectory } from './atif.ts';
import type { Facts } from './facts.ts';

/**
 * The port: turns one located session of one agent into one ATIF trajectory
 * (ADR 0006). Each agent has its own `Session` type, so an adapter cannot be
 * handed another agent's session.
 */
export interface Adapter<Session> {
  /** ATIF `agent.name`: `claude-code`, `codex`, … */
  readonly agent: string;
  read(session: Session, options?: ReadOptions): Promise<ReadResult>;
  /** What the trajectories this adapter wrote record, in types no agent names (ADR 0013). */
  readonly facts: Facts;
}

export interface ReadOptions {
  /** Read the session's subagents into `subagent_trajectories`. Default true. */
  subagents?: boolean;
  /**
   * The run the session is a segment of: the /clear chain a store's `chain()`
   * walks (ADR 0007). `id` becomes ATIF `session_id`, shared by every segment
   * of the run, and `continuedBy` becomes `continued_trajectory_ref`, the next
   * segment. Without it the trajectory's `session_id` is the session's own id.
   * It places the root trajectory only; embedded subagents keep their own.
   */
  run?: { id: string; continuedBy?: string };
}

export interface ReadResult {
  trajectory: Trajectory;
  diagnostics: Diagnostic[];
}

export type DiagnosticCode =
  /** A line that does not parse as a JSON object. */
  | 'invalid_json_line'
  /** The last line, still being written by the agent. */
  | 'partial_last_line'
  /** Bookkeeping with no step, counted by entry type. */
  | 'unmapped_entry'
  /** An `isSidechain` row inside a main transcript. */
  | 'sidechain_entry'
  /** A tool result whose call is not in the transcript. */
  | 'orphan_tool_result'
  /** A subagent whose spawning call could not be found. */
  | 'unlinked_subagent'
  /** A subagent transcript that could not be read. */
  | 'unreadable_subagent'
  /**
   * A session that could not be read. No read returns it: `read()` throws
   * `SessionReadError` for such a session (ADR 0009). It is the code a
   * consumer gives that error when it keeps one list of diagnostics (ADR 0013).
   */
  | 'unreadable_session'
  /** A memory file with no `---` fenced frontmatter, or frontmatter that is not a YAML mapping. */
  | 'invalid_memory_frontmatter'
  /** A memory file whose name or description is missing or empty, or whose type is not one of the four. */
  | 'invalid_memory_field'
  /** A write to a memory file whose `before` is not the previous write's `after` in the same activity walk: the file changed outside the tools in between. */
  | 'memory_changed_outside_tools'
  /** A Codex `stage1_outputs` row that does not fit its version's record: a blank summary, a v1 row without its raw memory, a time that is not whole seconds. */
  | 'invalid_memory_row'
  /** A Codex `memory_citation` without its entries list or `rolloutIds`, or with an entry that lacks its path, lines or note. */
  | 'invalid_memory_citation'
  /** The transcript names a saved tool output whose file is gone. */
  | 'missing_persisted_output';

export interface Diagnostic {
  code: DiagnosticCode;
  /** The file the diagnostic is about. */
  path: string;
  /** 1-based line, for a diagnostic about one line. */
  line?: number;
  /** How many entries it covers, for a counted diagnostic. */
  count?: number;
  /** The entry type an `unmapped_entry` diagnostic counts. */
  entryType?: string;
  message: string;
}
