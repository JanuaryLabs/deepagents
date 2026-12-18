import pMemoize from 'p-memoize';

import { SessionMirror, operatorClient } from '@deepagents/eve/mirror';
import { teamChannel, teamProfiles, teamTools } from '@deepagents/eve/team';
import { PostgresMailboxStore, Team } from '@deepagents/team';

import { pool } from './database.ts';
import { operator } from './operator.ts';
import { root } from './root.ts';
import { specialists } from './specialists.ts';

/** The mirror's operator client, on this process's own eve routes. */
export const client = operatorClient(
  operator,
  `http://127.0.0.1:${process.env.PORT ?? 3000}`,
);

/** One mirror for the channels, the profiles and the team tools, opened on first use. */
export const mirror = pMemoize(() => SessionMirror.open({ pool, client }));

const mailbox = pMemoize(() => PostgresMailboxStore.open({ pool }));

/** The coding agent and its Markdown specialists, in Codex's proactive mode: agents delegate without being asked. */
export const profiles = teamProfiles({
  team: Team.codex({ multiAgentMode: 'proactive' }),
  mirror,
  root,
  profiles: specialists,
});

/** The channel each specialist chat lives on. */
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
