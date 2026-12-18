import { httpBasic } from 'eve/channels/auth';

import { deepagentsChannel } from '@deepagents/eve/channel';
import { uploads } from '@deepagents/eve/uploads';

import { pool } from '../lib/database.ts';
import { docker } from '../lib/environment.ts';
import { marks } from '../lib/marks.ts';
import { client, mirror } from '../lib/mirror.ts';

const env = process.env;

/** The person's chats, on today's session routes, with the images they attach stored in the chat's sandbox. */
export default deepagentsChannel({
  pool,
  mirror,
  client,
  marks,
  auth: [
    httpBasic({
      username: env.SIMPLE_USER ?? 'local',
      password: env.SIMPLE_PASSWORD ?? '',
    }),
  ],
  uploads: uploads({
    environment: docker,
    directory: '/workspace/.uploads',
    maxBytes: 20 * 1024 * 1024,
  }),
});
