import { defineAgent } from 'eve';

import {
  scriptedModel,
  text,
  toolCall,
  userText,
} from '@deepagents/eve-testing/model';

/**
 * The scripted scenario, by the last user message: "tool" calls `lookup`,
 * "approve" calls `send` (which asks for approval), "ask" calls
 * `ask_question`, "delegate" calls the `helper` subagent, "slow" streams 40
 * deltas 100 ms apart, anything else (eve's own task notes included) replies
 * at once. A tool result gets a plain reply.
 */
const model = scriptedModel({
  answer: ({ prompt }) => {
    const last = prompt.at(-1);
    if (last?.role === 'tool') return text('done 0 ');
    const input = userText(last);
    if (input === 'tool') return toolCall('lookup', { query: input });
    if (input === 'approve') return toolCall('send', { to: input });
    if (input === 'ask') {
      return toolCall('ask_question', { question: 'Which one?' });
    }
    if (input === 'delegate') return toolCall('helper', { message: 'help me' });
    if (input === 'slow') {
      return {
        parts: text(Array.from({ length: 40 }, (_, index) => `word ${index} `)),
        chunkDelayInMs: 100,
      };
    }
    return text('word 0 ');
  },
});

export default defineAgent({
  model,
  modelContextWindowTokens: 64_000,
  experimental: { workflow: { world: '#world', retention: 'default' } },
});
