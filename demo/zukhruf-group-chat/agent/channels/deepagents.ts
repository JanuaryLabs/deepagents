import { httpBasic } from 'eve/channels/auth';

import { deepagentsChannel } from '@deepagents/eve/channel';

import { pool } from '../lib/database.ts';
import { marks } from '../lib/marks.ts';
import { client, mirror } from '../lib/team.ts';

const env = process.env;

/** The person's chats, on today's session routes. */
export default deepagentsChannel({
  pool,
  mirror,
  client,
  marks,
  auth: [
    httpBasic({
      username: env.GROUP_CHAT_USER ?? 'local',
      password: env.GROUP_CHAT_PASSWORD ?? '',
    }),
  ],
});
