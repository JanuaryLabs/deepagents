import pg from 'pg';

import { type HostWorld, createHostWorld } from '@deepagents/eve/world';

const env = process.env;

/** Every member of a group runs a turn at once, so the queue serves more steps than a group has members. */
const queueConcurrency = 12;

const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: queueConcurrency + 2,
  application_name: 'zukhruf-whatsapp',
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
