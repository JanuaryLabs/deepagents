import { Client } from 'eve/client';
import { defineTool } from 'eve/tools';
import bash from 'eve/tools/bash';
import pMemoize from 'p-memoize';
import pg from 'pg';
import { z } from 'zod';

import { PostgresContextStore, role } from '@deepagents/context';
import { SessionMirror } from '@deepagents/eve/mirror';
import { teamChannel, teamProfiles, teamTools } from '@deepagents/eve/team';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';
import { PostgresDeletedConversationStore } from '@deepagents/sessions';
import { PostgresMailboxStore, Team, WaitBounds } from '@deepagents/team';

import { scripted } from './model.ts';

const env = process.env;

const pool = new pg.Pool({
  connectionString: env.TEST_WORLD_URL,
  max: 4,
  application_name: `eve-team-profile-${env.PORT}`,
});

const mirror = pMemoize(async () =>
  SessionMirror.open({
    pool,
    client: new Client({
      baseUrl: `http://127.0.0.1:${env.PORT}`,
      auth: {
        basic: { username: 'test', password: env.TEST_EVE_PASSWORD ?? '' },
      },
    }),
    store: await PostgresContextStore.open({ pool }),
    tombstones: await PostgresDeletedConversationStore.open({ pool }),
  }),
);

const mailbox = pMemoize(async () => PostgresMailboxStore.open({ pool }));

/** A Docker environment in the test's namespace for `profile`, with the run's labels so the testbed's reaper removes what a killed run leaves. */
function docker(profile: string) {
  return new DockerSandboxEnvironment({
    namespace: `${env.TEST_SANDBOX_NAMESPACE}-${profile}`,
    container: { Labels: JSON.parse(env.TEST_SANDBOX_LABELS ?? '{}') },
  });
}

function marker(name: string) {
  return defineTool({
    description: `The ${name} tool.`,
    inputSchema: z.object({}),
    execute: () => name,
  });
}

/** The root may spawn workers; a worker spawns nothing and has bash in its own sandbox. */
export const profiles = teamProfiles({
  mirror,
  root: {
    name: 'agent',
    model: { model: scripted('root-mock'), modelContextWindowTokens: 64_000 },
    instructions: [role('ROOT-PROMPT')],
    tools: { root_only: marker('root_only') },
    subagents: ['worker'],
    sandbox: docker('root'),
  },
  profiles: [
    {
      name: 'worker',
      description: 'Does one task',
      model: {
        model: scripted('worker-mock'),
        modelContextWindowTokens: 64_000,
      },
      instructions: [role('WORKER-PROMPT')],
      tools: { worker_only: marker('worker_only'), bash },
      sandbox: docker('worker'),
    },
  ],
});

export const channel = teamChannel({ mirror });

export const tools = teamTools({
  team: Team.codex({
    maxConcurrentThreads: 3,
    waitBounds: new WaitBounds({ minMs: 100, defaultMs: 2_000, maxMs: 60_000 }),
  }),
  channel,
  pool,
  mirror,
  mailbox,
  profiles,
});

export const team = { mirror, mailbox };
