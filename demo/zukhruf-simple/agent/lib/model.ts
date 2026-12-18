import { openai } from '@ai-sdk/openai';

/** The agent's model; the test copies `scripted/agent/lib/model.ts` over this file. */
export const model = openai('gpt-5.6-luna');
