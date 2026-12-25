import type { Extra } from '../atif.ts';
import { type Facts, toolCallFacts } from '../facts.ts';
import { codexInterrupts, codexPrompts } from './readers.ts';

/**
 * Codex's readers, each mapped to the common facts (ADR 0013). Codex records
 * no tool denial and no answered dialog: the 300 newest rollouts on
 * 2026-12-04 held no approval decision and no user-input request.
 */
export const codexFacts: Facts = {
  interrupts: (trajectory) =>
    codexInterrupts(trajectory)
      // The user stopped the turn (Esc) or replaced it with a new message; a
      // review that ended is no interrupt by the user.
      .filter(({ reason }) => reason !== 'review_ended')
      .map(({ trajectoryId, stepId }) => ({ trajectoryId, stepId })),
  toolDenials: () => [],
  answers: () => [],
  prompts: (trajectory) =>
    codexPrompts(trajectory).map(({ trajectoryId, stepId, form, text }) => ({
      trajectoryId,
      stepId,
      form,
      text,
    })),
  toolCalls: (trajectory) =>
    toolCallFacts(trajectory, {
      timestamp: ({ extra }) => lineTime(extra),
      isError: ({ extra }) => record(extra?.codex)?.is_error === true,
      resultTimestamp: ({ extra }) => lineTime(extra),
    }),
};

/** The time of the rollout line an `extra` came from; undefined when the line gives none. */
function lineTime(extra: Extra | null | undefined): string | undefined {
  return stringOr(record(extra?.codex)?.timestamp);
}

function stringOr(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
