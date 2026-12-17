import { defineAgent } from 'eve';

import { scriptedModel, text } from '@deepagents/eve-testing/model';

const model = scriptedModel({ answer: () => text('helped') });

export default defineAgent({
  description: 'Helps the parent agent.',
  model,
  modelContextWindowTokens: 64_000,
  experimental: { workflow: { retention: 'default' } },
});
