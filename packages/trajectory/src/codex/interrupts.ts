import type { Trajectory } from '../atif.ts';
import { walkSteps } from '../steps.ts';

/**
 * Codex's `TurnAbortReason` (openai/codex `protocol`): `interrupted` when the
 * user stops the turn, `replaced` when a new turn takes its place,
 * `review_ended` when a review closes it. Codex adds reasons over time, so any
 * other string can appear.
 */
export type CodexTurnAbortReason =
  'interrupted' | 'replaced' | 'review_ended' | (string & {});

/** A Codex turn that ended before it completed: a `turn_aborted` event. */
export interface CodexInterrupt {
  /** The trajectory that holds the step: a subagent's own id for a subagent. */
  readonly trajectoryId: string;
  readonly stepId: number;
  readonly reason: CodexTurnAbortReason;
}

/**
 * Each turn that ended before it completed, in the trajectory and its
 * subagents, in step order: the system steps `CodexAdapter` makes from
 * `turn_aborted` events (ADR 0003).
 */
export function codexInterrupts(trajectory: Trajectory): CodexInterrupt[] {
  return [...walkSteps(trajectory)].flatMap(({ trajectoryId, step }) => {
    if (step.source !== 'system') return [];
    const event = record(record(step.extra?.codex)?.event_msg);
    if (event?.type !== 'turn_aborted') return [];
    return [
      {
        trajectoryId,
        stepId: step.step_id,
        reason: typeof event.reason === 'string' ? event.reason : '',
      },
    ];
  });
}

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
