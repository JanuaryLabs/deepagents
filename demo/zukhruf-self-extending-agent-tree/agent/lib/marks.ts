import { regenerateMarks } from '@deepagents/eve/regenerate';

import { pool } from './database.ts';

/** What the channel marks on a regenerate and the agent's compaction drops. */
export const marks = regenerateMarks({ pool });
