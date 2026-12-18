import pMemoize from 'p-memoize';

import { SessionMirror, operatorClient } from '@deepagents/eve/mirror';
import { teamChannel, teamProfiles, teamTools } from '@deepagents/eve/team';
import { PostgresMailboxStore, Team } from '@deepagents/team';

import { pool } from './database.ts';
import { manager } from './manager.ts';
import { operator } from './operator.ts';
import { participant } from './participant.ts';

/** The mirror's operator client, on this process's own eve routes. */
export const client = operatorClient(
  operator,
  `http://127.0.0.1:${process.env.PORT ?? 3000}`,
);

/** One mirror for the channels, the profiles and the team tools, opened on first use. */
export const mirror = pMemoize(() => SessionMirror.open({ pool, client }));

const mailbox = pMemoize(() => PostgresMailboxStore.open({ pool }));

/** The manager gives the floor to one participant at a time. */
export const profiles = teamProfiles({
  team: Team.codex(),
  mirror,
  root: manager,
  profiles: [
    participant(
      'community',
      'Evaluate accessibility, likely resident feedback, equity, and usage patterns.',
    ),
    participant(
      'environment',
      'Evaluate ecological impact, sustainability, native vegetation, and environmental constraints.',
    ),
    participant(
      'budget',
      'Evaluate construction cost, maintenance, staffing, delivery risk, and long-term operations.',
    ),
  ],
});

/** The channel each participant's chat lives on. */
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
