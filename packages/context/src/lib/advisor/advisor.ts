import { convertToModelMessages, generateText, tool } from 'ai';
import { z } from 'zod';
import dedent from 'dedent';

import type {
  AdvisorCallRecord,
  AdvisorConfig,
  AdvisorContext,
  AdvisorInstance,
} from './types.ts';

const TOOL_DESCRIPTION = dedent`
  Consult a stronger model for strategic guidance.
  Call this before starting complex work, when you are stuck or uncertain, or before declaring a task complete.
  No input needed — the advisor sees the full conversation and provides a plan, correction, or direction.
`;

function buildAdvisorSystem(
  executorSystem: string,
  configSystem: string | undefined,
  concise: boolean,
): string {
  if (configSystem) return configSystem;

  const base = dedent`
    You are an expert advisor reviewing an AI assistant's work.

    The assistant you are advising operates under these instructions:
    <executor_instructions>
    ${executorSystem}
    </executor_instructions>

    Review the full conversation and provide strategic guidance. Focus on:
    - The correct approach for the current task
    - Pitfalls or edge cases to watch for
    - Key priorities the assistant should address next
  `;

  if (concise) {
    return `${base}\n\nRespond in under 100 words using enumerated steps, not explanations.`;
  }

  return base;
}

export function createAdvisor(
  config: AdvisorConfig,
  context: AdvisorContext,
): AdvisorInstance {
  let callCount = 0;
  let inputTokensTotal = 0;
  let outputTokensTotal = 0;

  const concise = config.concise ?? true;

  const advisorTool = tool<Record<string, never>, string>({
    description: TOOL_DESCRIPTION,
    inputSchema: z.object({}),
    execute: async (_input: Record<string, never>, options) => {
      if (config.maxUses !== undefined && callCount >= config.maxUses) {
        return 'Advisor consultation limit reached. Proceed with your best judgment.';
      }

      const startTime = Date.now();

      const system = buildAdvisorSystem(
        context.system,
        config.system,
        concise,
      );

      const modelMessages = await convertToModelMessages(
        context.messages as never,
        { ignoreIncompleteToolCalls: true },
      );

      const result = await generateText({
        model: config.model,
        system,
        messages: modelMessages,
        abortSignal: options.abortSignal,
      });

      const record: AdvisorCallRecord = {
        index: callCount,
        inputTokens: result.usage.inputTokens ?? 0,
        outputTokens: result.usage.outputTokens ?? 0,
        durationMs: Date.now() - startTime,
      };

      callCount++;
      inputTokensTotal += record.inputTokens;
      outputTokensTotal += record.outputTokens;

      config.onCall?.(record);

      return result.text;
    },
  });

  return {
    tool: advisorTool,
    get calls() {
      return callCount;
    },
    get totalInputTokens() {
      return inputTokensTotal;
    },
    get totalOutputTokens() {
      return outputTokensTotal;
    },
    reset() {
      callCount = 0;
      inputTokensTotal = 0;
      outputTokensTotal = 0;
    },
  };
}
