import { Client } from 'eve/client';
import pg from 'pg';

import { SessionMirror } from '@deepagents/eve/mirror';

import { operator } from './agent/lib/operator.ts';

/*
 * Ledger (#8799, strike 2): the source is demo/zukhruf-schedules/mirror.ts;
 * this copy differs only in its pool's name. Mirror every fix in both copies
 * and name both files in the commit.
 */
const env = process.env;

const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: 4,
  application_name: 'zukhruf-research-bot-mirror',
});
const client = new Client({
  baseUrl: env.EVE_URL ?? 'http://127.0.0.1:3000',
  auth: { basic: operator },
});

const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort());
process.once('SIGTERM', () => stopping.abort());

try {
  await using mirror = await SessionMirror.open({ pool, client });
  console.log('mirror running');
  await mirror.run(stopping.signal);
} finally {
  await pool.end();
}
