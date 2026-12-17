import { defineAgent } from 'eve';

import { profiles } from './lib/team.ts';

export default defineAgent({
  model: profiles.model,
  defaultTools: false,
  experimental: { workflow: { world: '#world', retention: 'default' } },
});
