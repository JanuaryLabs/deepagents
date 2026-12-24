import { defineAgent } from 'eve';

import { scriptedModel, text } from '@deepagents/eve-testing/model';

const model = scriptedModel({
  answer: () => text(`reply from port ${process.env.PORT ?? ''}`),
});

export default defineAgent({
  model,
  modelContextWindowTokens: 64_000,
  experimental: { workflow: { world: '#world', retention: 'default' } },
});
