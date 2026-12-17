import { httpBasic } from 'eve/channels/auth';
import { Client } from 'eve/client';
import pg from 'pg';

import { deepagentsChannel } from '@deepagents/eve/channel';
import { SessionMirror } from '@deepagents/eve/mirror';
import { regenerateMarks } from '@deepagents/eve/regenerate';

/*
 * Copy (strike 3) of test/channel-fixture/agent/channels/deepagents.ts, which
 * test/uploads-fixture/agent/channels/deepagents.ts copies with uploads: the
 * chats schedule imports the channel it targets from here, and a fixture's
 * imports resolve inside its own folder. Mirror a fix in each file.
 */

const env = process.env;
const password = env.TEST_EVE_PASSWORD ?? '';

const pool = new pg.Pool({
  connectionString: env.TEST_WORLD_URL,
  max: 4,
  application_name: 'eve-channel',
});

/** The operator eve's channel admits to every session and to `/eve/v1/info`. */
const operator = new Client({
  baseUrl: `http://127.0.0.1:${env.PORT}`,
  auth: { basic: { username: 'test', password } },
});

export default deepagentsChannel({
  pool,
  mirror: () => SessionMirror.open({ pool, client: operator }),
  client: operator,
  marks: regenerateMarks({ pool }),
  auth: [
    httpBasic({ username: 'grace', password }),
    httpBasic({ username: 'mallory', password }),
  ],
});
