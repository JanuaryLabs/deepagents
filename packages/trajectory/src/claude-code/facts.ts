import type { Extra } from '../atif.ts';
import { type Facts, type ToolDenial, toolCallFacts } from '../facts.ts';
import {
  type ClaudeCodeToolDenial,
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
    claudeCodeToolDenials(trajectory).map(commonDenial),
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
    toolCallFacts(trajectory, {
      timestamp: ({ extra }) => entryTime(extra),
      isError: ({ extra }) => record(extra?.claude_code)?.is_error === true,
      resultTimestamp: ({ extra }) => entryTime(extra),
    }),
};

/** The denial without what only Claude Code records of a refusal: the hook's event, the classifier's part and the decision. */
function commonDenial(denial: ClaudeCodeToolDenial): ToolDenial {
  if (denial.kind !== 'refused') return denial;
  const { kind, by, trajectoryId, stepId, toolCallId, tool, reason } = denial;
  return { kind, by, trajectoryId, stepId, toolCallId, tool, reason };
}

/** The time of the transcript entry an `extra` came from; undefined when the entry holds none that parses. */
function entryTime(extra: Extra | null | undefined): string | undefined {
  const timestamp = record(extra?.claude_code)?.timestamp;
  return typeof timestamp === 'string' && !Number.isNaN(Date.parse(timestamp))
    ? timestamp
    : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
