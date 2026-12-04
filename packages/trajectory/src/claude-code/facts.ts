import type { Facts } from '../facts.ts';
import {
  claudeCodeAnswers,
  claudeCodeInterrupts,
  claudeCodePrompts,
  claudeCodeToolDenials,
} from './readers.ts';

/** Claude Code's readers, each mapped to the common facts (ADR 0013). */
export const claudeCodeFacts: Facts = {
  interrupts: (trajectory) =>
    claudeCodeInterrupts(trajectory).map(({ trajectoryId, stepId }) => ({
      trajectoryId,
      stepId,
    })),
  toolDenials: (trajectory) =>
    claudeCodeToolDenials(trajectory).map((denial) => ({
      trajectoryId: denial.trajectoryId,
      stepId: denial.stepId,
      toolCallId: denial.toolCallId,
      tool: denial.tool,
      by: denial.kind,
      reason: denial.kind === 'hook' ? denial.reason : denial.message,
    })),
  answers: (trajectory) =>
    claudeCodeAnswers(trajectory).map(({ trajectoryId, stepId, answers }) => ({
      trajectoryId,
      stepId,
      answers,
    })),
  prompts: (trajectory) =>
    claudeCodePrompts(trajectory).map(
      ({ trajectoryId, stepId, form, text }) => ({
        trajectoryId,
        stepId,
        form,
        text,
      }),
    ),
};
