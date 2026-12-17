import { openai } from '@ai-sdk/openai';

/** Each agent type's model; the test copies `scripted/agent/lib/models.ts` over this file. */
export const models = {
  root: openai('gpt-5.6-luna'),
  planner: openai('gpt-4.1'),
  /** The Responses API, which runs OpenAI's hosted web search. */
  researcher: openai.responses('gpt-4.1'),
};
