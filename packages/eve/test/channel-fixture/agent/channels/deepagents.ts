import { httpBasic } from 'eve/channels/auth';
import pg from 'pg';

import { deepagentsChannel } from '@deepagents/eve/channel';
import { SessionMirror, operatorClient } from '@deepagents/eve/mirror';
import { regenerateMarks } from '@deepagents/eve/regenerate';

const env = process.env;
const password = env.TEST_EVE_PASSWORD ?? '';

const pool = new pg.Pool({
  connectionString: env.TEST_WORLD_URL,
  max: 4,
  application_name: 'eve-channel',
});

/** The operator eve's channel admits to every session and to `/eve/v1/info`. */
const operator = operatorClient(
  { username: 'test', password },
  `http://127.0.0.1:${env.PORT ?? ''}`,
);

export default deepagentsChannel({
  pool,
  schema: 'channel_lock',
  mirror: () => SessionMirror.open({ pool, client: operator }),
  client: operator,
  marks: regenerateMarks({ pool }),
  auth: [
    httpBasic({ username: 'grace', password }),
    httpBasic({ username: 'mallory', password }),
  ],
});
