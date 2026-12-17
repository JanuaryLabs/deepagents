// One host process that runs the mirror: every process runs `run`, one leads.
import pg from 'pg';

import { SessionMirror, operatorClient } from '@deepagents/eve/mirror';

const env = process.env;
const pool = new pg.Pool({ connectionString: env.TEST_MIRROR_URL, max: 4 });
const client = operatorClient(
  { username: 'test', password: env.TEST_EVE_PASSWORD ?? '' },
  env.TEST_EVE_ORIGIN ?? '',
);
const stopping = new AbortController();
process.once('SIGTERM', () => stopping.abort());
await using mirror = await SessionMirror.open({ pool, client });
console.log('mirror running');
await mirror.run(stopping.signal);
await pool.end();
