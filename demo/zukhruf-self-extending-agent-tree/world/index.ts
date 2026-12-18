import pg from 'pg';

import { type HostWorld, createHostWorld } from '@deepagents/eve/world';

const env = process.env;

/** The root and a child can run turns at once. */
const queueConcurrency = 4;

const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: queueConcurrency + 2,
  application_name: 'zukhruf-self-extending-agent-tree-world',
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
