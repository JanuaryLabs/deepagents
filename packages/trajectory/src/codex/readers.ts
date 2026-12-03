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

/** What the user typed in a Codex thread. Codex records no slash command, and a `!` command almost never (1 in every rollout up to 2026-12-03), so typed text is the one form. */
export interface CodexPrompt {
  readonly form: 'typed';
  /** The trajectory that holds the step: a subagent's own id for a subagent. */
  readonly trajectoryId: string;
  readonly stepId: number;
  readonly text: string;
}

/**
 * Each prompt the user typed, in the trajectory and its subagents, in step
 * order: the user steps `CodexAdapter` makes from typed messages. An injected
 * event (a subagent notification, another agent's message) carries an
 * `origin_kind` and a compaction summary is marked; neither is typed.
 * Generated and context messages are system steps.
 */
export function codexPrompts(trajectory: Trajectory): CodexPrompt[] {
  return [...walkSteps(trajectory)].flatMap(({ trajectoryId, step }) =>
    step.source === 'user' &&
    typeof step.message === 'string' &&
    step.extra?.origin_kind === undefined &&
    step.extra?.is_compact_summary !== true
      ? [
          {
            form: 'typed',
            trajectoryId,
            stepId: step.step_id,
            text: step.message,
          },
        ]
      : [],
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
