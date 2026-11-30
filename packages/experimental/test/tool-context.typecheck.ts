import { tool } from 'ai';
import { z } from 'zod';

import type { AgentModel } from '@deepagents/context';
import {
  type AgentPluginDefinition,
  type DefinedAgentDeclaration,
  type ZukhrufSandboxDeclaration,
  defineAgent,
  defineTool,
  turnContextSchema,
} from '@deepagents/experimental/zukhruf';

declare const model: AgentModel;
declare const sandbox: ZukhrufSandboxDeclaration;
const input = z.object({});
const agent = { name: 'clinician', model, sandbox, instructions: [] };

const patient = defineTool({
  inputSchema: input,
  contextSchema: turnContextSchema.pick({ conversation: true }),
  recovery: 'idempotent',
  execute: (_input, { context }) => context.conversation.chatId,
});
const untyped = tool({ inputSchema: input, execute: () => 'ok' });
const tenant = defineTool({
  inputSchema: input,
  contextSchema: z.object({ tenant: z.string() }),
  execute: (_input, { context }) => context.tenant,
});
const numericChatId = defineTool({
  inputSchema: input,
  contextSchema: z.object({ conversation: z.object({ chatId: z.number() }) }),
  execute: (_input, { context }) => context.conversation.chatId,
});

export function verifyDeclaredToolContext(): DefinedAgentDeclaration[] {
  return [
    defineAgent({ ...agent, tools: { patient, untyped } }),
    defineAgent({
      ...agent,
      // @ts-expect-error The turn context has no tenant.
      tools: { tenant },
    }),
    defineAgent({
      ...agent,
      // @ts-expect-error The turn context's chatId is a string.
      tools: { numericChatId },
    }),
  ];
}

export function verifyPluginToolContext(): AgentPluginDefinition[] {
  return [
    {
      name: 'clinic',
      create: () => ({
        tools: { patient, untyped },
        initialize: async () => ({ tools: { patient, untyped } }),
      }),
    },
    {
      name: 'clinic',
      create: () => ({
        // @ts-expect-error The turn context has no tenant.
        tools: { tenant },
      }),
    },
    {
      name: 'clinic',
      create: () => ({
        // @ts-expect-error The turn context's chatId is a string.
        initialize: async () => ({ tools: { numericChatId } }),
      }),
    },
  ];
}
