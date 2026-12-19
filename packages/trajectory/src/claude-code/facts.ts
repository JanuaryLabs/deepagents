import { type Facts, toolCallFacts } from '../facts.ts';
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
  toolCalls: (trajectory) =>
    toolCallFacts(trajectory, (result) => {
      const claudeCode = record(result.extra?.claude_code);
      const timestamp = claudeCode?.timestamp;
      return {
        isError: claudeCode?.is_error === true,
        ...(typeof timestamp === 'string' &&
        !Number.isNaN(Date.parse(timestamp))
          ? { timestamp }
          : {}),
      };
    }),
};

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
