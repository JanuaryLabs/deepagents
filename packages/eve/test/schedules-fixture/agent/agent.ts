import { defineAgent } from 'eve';

import {
  commandAnswer,
  scriptedModel,
  text,
} from '@deepagents/eve-testing/model';

/** The command protocol's `CMD <tool> <json>` and `RESULT <output>`; any other turn replies `ok`. */
const model = scriptedModel({
  answer: (call) => commandAnswer(call) ?? text('ok'),
});

export default defineAgent({
  model,
  modelContextWindowTokens: 64_000,
  experimental: { workflow: { world: '#world', retention: 'default' } },
});
