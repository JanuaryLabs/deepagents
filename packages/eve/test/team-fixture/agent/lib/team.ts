import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import pMemoize from 'p-memoize';
import pg from 'pg';

import { SessionMirror, operatorClient } from '@deepagents/eve/mirror';
import { teamChannel, teamProfiles, teamTools } from '@deepagents/eve/team';
import { MailboxStore, Team, WaitBounds } from '@deepagents/team';

import { model as mock } from './model.ts';

const env = process.env;

const pool = new pg.Pool({
  connectionString: env.TEST_WORLD_URL,
  max: 4,
  application_name: `eve-team-${env.PORT ?? ''}`,
});

const mirror = pMemoize(() =>
  SessionMirror.open({
    pool,
    client: operatorClient(
      { username: 'test', password: env.TEST_EVE_PASSWORD ?? '' },
      `http://127.0.0.1:${env.PORT ?? ''}`,
    ),
  }),
);

const mailbox = pMemoize(
  async () =>
    new MailboxStore(
      new PostgresDatabase(new NodePostgresQueryable(pool), {
        schema: 'public',
        migrate: env.TEST_MAILBOX_MIGRATE !== 'false',
      }),
    ),
);

export const channel = teamChannel({ mirror });

const model = { model: mock, modelContextWindowTokens: 64_000 };

/** One scripted model for every agent in a tree of three: the root and two resident children at most; the root may spawn workers, a worker nothing. */
export const profiles = teamProfiles({
  team: Team.codex({
    maxConcurrentThreads: 3,
    waitBounds: new WaitBounds({ minMs: 100, defaultMs: 2_000, maxMs: 60_000 }),
  }),
  mirror,
  root: { name: 'agent', model, instructions: [], subagents: ['worker'] },
  profiles: [
    { name: 'worker', description: 'Does one task.', model, instructions: [] },
  ],
});

export const tools = teamTools({
  channel,
  pool,
  mirror,
  mailbox,
  profiles,
});

export const team = { mirror, mailbox };
