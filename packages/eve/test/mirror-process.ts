// One host process that runs the mirror: every process runs `run`, one leads.
import { Client } from 'eve/client';
import pg from 'pg';

import { SessionMirror } from '@deepagents/eve/mirror';

const env = process.env;
const pool = new pg.Pool({ connectionString: env.TEST_MIRROR_URL, max: 4 });
const client = new Client({
  baseUrl: env.TEST_EVE_ORIGIN ?? '',
  auth: {
    basic: { username: 'test', password: env.TEST_EVE_PASSWORD ?? '' },
  },
});
await using mirror = await SessionMirror.open({ pool, client });
const stopping = new AbortController();
process.once('SIGTERM', () => stopping.abort());
console.log('mirror running');
await mirror.run(stopping.signal);
await pool.end();
