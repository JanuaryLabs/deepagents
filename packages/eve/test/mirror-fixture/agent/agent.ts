import { defineAgent } from 'eve';

import { scriptedModel, text, userText } from '@deepagents/eve-testing/model';

/** A user message holding "slow" gets 40 text deltas 100 ms apart, so a test can stop a mirror mid-turn. */
const model = scriptedModel({
  answer: ({ prompt }) =>
    userText(prompt.at(-1)).includes('slow')
      ? {
          parts: text(
            Array.from({ length: 40 }, (_, index) => `word ${index} `),
          ),
          chunkDelayInMs: 100,
        }
      : text('word 0 '),
});

export default defineAgent({
  model,
  modelContextWindowTokens: 64_000,
  experimental: { workflow: { world: '#world', retention: 'default' } },
});
