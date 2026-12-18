import { openai } from '@ai-sdk/openai';

/** Each agent type's model; the test copies `scripted/agent/lib/models.ts` over this file. */
export const models = {
  root: openai('gpt-5.6-luna'),
  specialist: openai('gpt-5.6-luna'),
};
