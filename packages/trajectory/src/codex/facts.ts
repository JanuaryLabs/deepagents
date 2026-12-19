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
    toolCallFacts(trajectory, (result) => {
      const timestamp = result.extra?.timestamp;
      return {
        isError: result.extra?.is_error === true,
        ...(typeof timestamp === 'string' ? { timestamp } : {}),
      };
    }),
};
