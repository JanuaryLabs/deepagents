import { defineAgent } from 'eve';

import { regenerateCompaction } from '@deepagents/eve/regenerate';

import { marks } from './lib/marks.ts';
import { model } from './lib/model.ts';

export default defineAgent({
  model,
  experimental: {
    workflow: { world: '#world', retention: 'default' },
    compaction: regenerateCompaction(marks),
  },
});
