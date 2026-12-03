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

/** A Codex turn ended before it completed: a `turn_aborted` event. */
export interface CodexInterrupt {
  readonly kind: 'interrupt';
  /** The trajectory that holds the step: a subagent's own id for a subagent. */
  readonly trajectoryId: string;
  readonly stepId: number;
  readonly reason: CodexTurnAbortReason;
}

export type CodexSignal = CodexInterrupt;

/** The marks in a Codex trajectory, its subagents' included, that a turn was stopped, in step order. */
export function codexSignals(trajectory: Trajectory): CodexSignal[] {
  const signals: CodexSignal[] = [];
  for (const { trajectoryId, step } of walkSteps(trajectory)) {
    if (step.source !== 'system') continue;
    const event = record(record(step.extra?.codex)?.event_msg);
    if (event?.type !== 'turn_aborted') continue;
    signals.push({
      kind: 'interrupt',
      trajectoryId,
      stepId: step.step_id,
      reason: typeof event.reason === 'string' ? event.reason : '',
    });
  }
  return signals;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
