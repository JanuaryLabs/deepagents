import { defineAgent } from 'eve';
import { appendFile } from 'node:fs/promises';

import {
  scriptedModel,
  text,
  toolCall,
  userText,
} from '@deepagents/eve-testing/model';

/**
 * Appends every prompt it reads to `TEST_PROMPTS_FILE`, one JSON line each.
 * A turn whose input is "ping" calls the `ping` tool first; every other model
 * call answers "ok".
 */
const model = scriptedModel({
  answer: async ({ prompt }) => {
    await appendFile(
      process.env.TEST_PROMPTS_FILE ?? '',
      `${JSON.stringify(prompt)}\n`,
    );
    return userText(prompt.at(-1)) === 'ping'
      ? toolCall('ping', {})
      : text('ok');
  },
});

export default defineAgent({
  model,
  modelContextWindowTokens: 64_000,
  experimental: { workflow: { world: '#world', retention: 'default' } },
});
