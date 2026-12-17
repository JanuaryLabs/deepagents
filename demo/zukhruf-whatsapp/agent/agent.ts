import { openai } from '@ai-sdk/openai';
import { defineAgent } from 'eve';

export default defineAgent({
  model: openai('gpt-5.6-terra'),
  experimental: { workflow: { world: '#world', retention: 'default' } },
});
