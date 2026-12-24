import pg from 'pg';

import { type HostWorld, createHostWorld } from '@deepagents/eve/world';

const env = process.env;

const pool = new pg.Pool({
  connectionString: env.TEST_WORLD_URL,
  max: Number(env.TEST_WORLD_POOL_MAX),
  application_name: `eve-world-${env.PORT ?? ''}`,
});

export default function createWorld(): HostWorld {
  const world = createHostWorld({
    pool,
    deploymentId: env.TEST_WORLD_DEPLOYMENT_ID ?? '',
    queueConcurrency: Number(env.TEST_WORLD_QUEUE_CONCURRENCY),
    jobLockStaleSeconds: 30,
    env,
  });
  // Stands in for a world-postgres release on a newer spec (5.7.0 and 5.8.0
  // declare 11) without a second install of world-postgres.
  const declared = env.TEST_WORLD_DECLARED_SPEC;
  return declared === undefined
    ? world
    : { ...world, specVersion: Number(declared) };
}
