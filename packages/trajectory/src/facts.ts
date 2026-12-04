import type { Trajectory } from './atif.ts';

/**
 * What a transcript records about the people and rules around the agent, in
 * the same types for every agent (ADR 0013). Each adapter fills each reader
 * from its own `extra`; an agent that does not record a fact returns `[]`.
 * Each reader walks the trajectory and its subagents, in step order.
 */
export interface Facts {
  /** Each time the user stopped the agent. */
  interrupts(trajectory: Trajectory): Interrupt[];
  /** Each tool call a hook or a permission rule refused. */
  toolDenials(trajectory: Trajectory): ToolDenial[];
  /** Each dialog the user answered. */
  answers(trajectory: Trajectory): Answer[];
  /** Each thing the user typed. */
  prompts(trajectory: Trajectory): Prompt[];
}

/** Where a fact is: the trajectory that holds its step (a subagent's own id for a subagent), and the step. */
interface Located {
  readonly trajectoryId: string;
  readonly stepId: number;
}

/** The user stopped the agent. */
export type Interrupt = Located;

/** A tool call the agent was not allowed to run. */
export interface ToolDenial extends Located {
  readonly toolCallId: string;
  readonly tool: string;
  readonly by: 'hook' | 'permission';
  /** The text the agent read: the hook's words, or the permission message. */
  readonly reason: string;
}

/** The user's answer to one dialog the agent opened. */
export interface Answer extends Located {
  /** In the dialog's question order; a question the user left unanswered is absent. */
  readonly answers: readonly {
    readonly question: string;
    /** The chosen labels, or the user's own words when they typed instead. */
    readonly answer: string;
    /** Free-text notes the user added to the selection. */
    readonly notes?: string;
  }[];
}

/**
 * What the user typed: plain text, a slash command with its arguments, or a
 * shell command. `text` is the user's own words.
 */
export interface Prompt extends Located {
  readonly form: 'typed' | 'command' | 'bash';
  readonly text: string;
}

/** A tool call that wrote a file of the agent's memory (ADR 0013, ADR 0011). */
export interface MemoryWrite extends Located {
  readonly toolCallId: string;
  readonly path: string;
  /** `created` a new file, `updated` (replaced) one whole, or `edited` part of one. */
  readonly kind: 'created' | 'updated' | 'edited';
  /** The text that reached disk; null when the agent's record does not give it. */
  readonly after: string | null;
  /** The file before the write; null for a new file or when the record does not keep it. */
  readonly before: string | null;
}
