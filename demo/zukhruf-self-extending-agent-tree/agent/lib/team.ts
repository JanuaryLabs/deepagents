import pMemoize from 'p-memoize';

import { SessionMirror, operatorClient } from '@deepagents/eve/mirror';
import { teamChannel, teamProfiles, teamTools } from '@deepagents/eve/team';
import { PostgresMailboxStore, Team } from '@deepagents/team';

import { pool } from './database.ts';
import { generalTask } from './general-task.ts';
import { operator } from './operator.ts';
import { root } from './root.ts';
import { skillAuthority } from './skill-authority.ts';

/** The mirror's operator client, on this process's own eve routes. */
export const client = operatorClient(
  operator,
  `http://127.0.0.1:${process.env.PORT ?? 3000}`,
);

/** One mirror for the channels, the profiles and the team tools, opened on first use. */
export const mirror = pMemoize(() => SessionMirror.open({ pool, client }));

const mailbox = pMemoize(() => PostgresMailboxStore.open({ pool }));

/** The root commissions skills and delegates tasks; every session shares the root's environment. */
export const profiles = teamProfiles({
  team: Team.codex(),
  mirror,
  root,
  profiles: [skillAuthority, generalTask],
});

/** The channel each child's chat lives on. */
export const channel = teamChannel({ mirror });

export const tools = teamTools({
  channel,
  pool,
  mirror,
  mailbox,
  profiles,
});

/** What `teamInstructions` drains each turn's mail from. */
export const team = { mirror, mailbox };
