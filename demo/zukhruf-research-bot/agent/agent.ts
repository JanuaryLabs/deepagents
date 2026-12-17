import { defineAgent } from 'eve';

import { regenerateCompaction } from '@deepagents/eve/regenerate';

import { marks } from './lib/marks.ts';
import { profiles } from './lib/team.ts';

/** One eve agent: each session runs as its team profile, chosen from its lineage in the mirror. */
export default defineAgent({
  model: profiles.model,
  defaultTools: false,
  experimental: {
    workflow: { world: '#world', retention: 'default' },
    compaction: regenerateCompaction(marks),
  },
});
