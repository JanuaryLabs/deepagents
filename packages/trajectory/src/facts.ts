import type { ObservationResult, ToolCall, Trajectory } from './atif.ts';
import { resultText, walkToolCalls } from './steps.ts';

/**
 * What a transcript records about the people and rules around the agent, in
 * the same types for every agent (ADR 0013). Each adapter fills each reader
 * from its own `extra`; an agent that does not record a fact returns `[]`.
 * Each reader walks the trajectory and its subagents, in step order.
 */
export interface Facts {
  /** Each time the user stopped the agent. */
  interrupts(trajectory: Trajectory): Interrupt[];
  /** Each tool call the agent's record marks denied: refused, interrupted or cancelled. */
  toolDenials(trajectory: Trajectory): ToolDenial[];
  /** Each dialog the user answered. */
  answers(trajectory: Trajectory): Answer[];
  /** Each thing the user typed. */
  prompts(trajectory: Trajectory): Prompt[];
  /** Each tool call the agent made, joined to its result when the transcript holds one. */
  toolCalls(trajectory: Trajectory): ToolCallFact[];
}

/** Where a fact is: the trajectory that holds its step (a subagent's own id for a subagent), and the step. */
interface Located {
  readonly trajectoryId: string;
  readonly stepId: number;
}

/** The user stopped the agent. */
export type Interrupt = Located;

interface ToolDenialBase extends Located {
  readonly toolCallId: string;
  readonly tool: string;
  /** The text the agent read in place of the tool's result; of a hook's, its own words. */
  readonly reason: string;
}

/** A tool call that was refused, so it did not run. */
export interface RefusedToolCall extends ToolDenialBase {
  readonly kind: 'refused';
  /**
   * Who refused it: a hook, a permission rule, mode or safety check, auto
   * mode's classifier, or the user. `unrecorded` when the agent's record does
   * not say; the words of `reason` are no proof.
   */
  readonly by: 'hook' | 'permission' | 'auto-mode' | 'user' | 'unrecorded';
}

/** A tool call that stopped before its result was recorded. Nobody refused it, and it may have run in part or in full. */
export interface InterruptedToolCall extends ToolDenialBase {
  readonly kind: 'interrupted';
}

/** A tool call that was dropped before it ran, because the turn paused or was stopped. Nobody judged the call itself. */
export interface CancelledToolCall extends ToolDenialBase {
  readonly kind: 'cancelled';
}

/** A tool call the agent marks denied with a kind this package does not know, so whether it ran is unknown. */
export interface UnrecognizedToolDenial extends ToolDenialBase {
  readonly kind: 'unrecognized';
  /** The kind as the agent wrote it. */
  readonly recorded: string;
}

/**
 * A tool call whose result the agent's record marks denied. Only a `refused`
 * call was not allowed to run.
 */
export type ToolDenial =
  | RefusedToolCall
  | InterruptedToolCall
  | CancelledToolCall
  | UnrecognizedToolDenial;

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

/** A tool output the agent saved outside its transcript, in full. */
export interface PersistedOutput extends Located {
  readonly toolCallId: string;
  readonly text: string;
}

interface ToolCallBase extends Located {
  /**
   * The ISO time the agent's record gives the call itself, which can be
   * later than its step's: a step has the time of its first entry. Absent when
   * the record gives the call none.
   */
  readonly timestamp?: string;
  readonly toolCallId: string;
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

/** A tool call whose result the transcript holds. */
export interface ReturnedToolCall extends ToolCallBase {
  readonly kind: 'returned';
  /**
   * The result's text as the transcript kept it. For an output Claude Code
   * saved to `tool-results/`, that is its `<persisted-output>` preview;
   * `Store.persistedOutputs` gives the full text.
   */
  readonly result: string;
  /** The transcript marks the result failed: Claude Code's `is_error`, Codex's failed event or non-zero exit code. */
  readonly isError: boolean;
  /** The ISO time the result came back; absent when the agent's record gives none. */
  readonly resultTimestamp?: string;
}

/** A tool call with no result in the transcript: the session stopped or ended before it came back. */
export interface UnreturnedToolCall extends ToolCallBase {
  readonly kind: 'unreturned';
}

/** A tool call the agent made, with its result or without one. */
export type ToolCallFact = ReturnedToolCall | UnreturnedToolCall;

/** How an adapter reads what it keeps of a call and of its result in `extra`. */
interface ToolCallReader {
  /** The ISO time of the call's own entry. */
  timestamp(call: ToolCall): string | undefined;
  isError(result: ObservationResult): boolean;
  /** The ISO time of the result's own entry. */
  resultTimestamp(result: ObservationResult): string | undefined;
}

/**
 * Each tool call of the trajectory and its subagents, in step order and in
 * call order within a step, joined to its result.
 */
export function toolCallFacts(
  trajectory: Trajectory,
  reader: ToolCallReader,
): ToolCallFact[] {
  return [...walkToolCalls(trajectory)].map(
    ({ trajectoryId, step, call, result }): ToolCallFact => {
      const timestamp = reader.timestamp(call);
      const base = {
        trajectoryId,
        stepId: step.step_id,
        ...(timestamp === undefined ? {} : { timestamp }),
        toolCallId: call.tool_call_id,
        tool: call.function_name,
        arguments: call.arguments,
      };
      if (result === undefined) return { kind: 'unreturned', ...base };
      const resultTimestamp = reader.resultTimestamp(result);
      return {
        kind: 'returned',
        ...base,
        result: resultText(result.content),
        isError: reader.isError(result),
        ...(resultTimestamp === undefined ? {} : { resultTimestamp }),
      };
    },
  );
}
