import { openai } from '@ai-sdk/openai';

/** Each agent type's model; the test copies `scripted/agent/lib/models.ts` over this file. */
export const models = {
  manager: openai('gpt-5.6-terra'),
  participant: openai('gpt-5.6-luna'),
};
