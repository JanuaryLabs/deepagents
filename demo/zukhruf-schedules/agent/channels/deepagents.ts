import { httpBasic } from 'eve/channels/auth';

import { deepagentsChannel } from '@deepagents/eve/channel';

import { pool } from '../lib/database.ts';
import { marks } from '../lib/marks.ts';
import { client, mirror } from '../lib/mirror.ts';

const env = process.env;

/** The person's chats, on today's session routes; every schedule occurrence starts a new one for its creator. */
export default deepagentsChannel({
  pool,
  mirror,
  client,
  marks,
  auth: [
    httpBasic({
      username: env.SCHEDULES_USER ?? 'local',
      password: env.SCHEDULES_PASSWORD ?? '',
    }),
  ],
});
