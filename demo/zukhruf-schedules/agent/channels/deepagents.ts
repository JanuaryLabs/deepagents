import { httpBasic } from 'eve/channels/auth';

import { deepagentsChannel } from '@deepagents/eve/channel';
import { SessionMirror, operatorClient } from '@deepagents/eve/mirror';

import { pool } from '../lib/database.ts';
import { marks } from '../lib/marks.ts';
import { operator } from '../lib/operator.ts';

const env = process.env;

const client = operatorClient(operator, `http://127.0.0.1:${env.PORT ?? 3000}`);

/** The person's chats, on today's session routes; every schedule occurrence starts a new one for its creator. */
export default deepagentsChannel({
  pool,
  mirror: () => SessionMirror.open({ pool, client }),
  client,
  marks,
  auth: [
    httpBasic({
      username: env.SCHEDULES_USER ?? 'local',
      password: env.SCHEDULES_PASSWORD ?? '',
    }),
  ],
});
