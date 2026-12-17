import { Client } from 'eve/client';
import pMemoize from 'p-memoize';

import { SessionMirror } from '@deepagents/eve/mirror';
import { teamChannel, teamProfiles, teamTools } from '@deepagents/eve/team';
import { PostgresMailboxStore, Team } from '@deepagents/team';

import { pool } from './database.ts';
import { operator } from './operator.ts';
import { planner } from './planner.ts';
import { researcher } from './researcher.ts';
import { root } from './root.ts';

/** The mirror's operator client, on this process's own eve routes. */
export const client = new Client({
  baseUrl: `http://127.0.0.1:${process.env.PORT ?? 3000}`,
  auth: { basic: operator },
});

/** One mirror for the channels, the profiles and the team tools, opened on first use. */
export const mirror = pMemoize(() => SessionMirror.open({ pool, client }));

const mailbox = pMemoize(() => PostgresMailboxStore.open({ pool }));

/** The root may spawn a planner, and a planner its researchers. */
export const profiles = teamProfiles({
  mirror,
  root,
  profiles: [planner, researcher],
});

/** The channel each planner and researcher chat lives on. */
export const channel = teamChannel({ mirror });

/** The root, a planner and its three researchers can all run at once. */
export const tools = teamTools({
  team: Team.codex({ maxConcurrentThreads: 5 }),
  channel,
  pool,
  mirror,
  mailbox,
  profiles,
});

/** What `teamInstructions` drains each turn's mail from. */
export const team = { mirror, mailbox };
