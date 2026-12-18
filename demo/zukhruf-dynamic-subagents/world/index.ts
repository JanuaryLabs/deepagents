import pg from 'pg';

import { type HostWorld, createHostWorld } from '@deepagents/eve/world';

const env = process.env;

/** The coding agent and its specialists can run turns at once. */
const queueConcurrency = 4;

const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: queueConcurrency + 2,
  application_name: 'zukhruf-dynamic-subagents-world',
});

export default function createWorld(): HostWorld {
  return createHostWorld({
    pool,
    deploymentId: env.WORKFLOW_POSTGRES_DEPLOYMENT_ID ?? '',
    queueConcurrency,
    jobLockStaleSeconds: 30,
    env,
  });
}
