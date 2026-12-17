import { httpBasic } from 'eve/channels/auth';
import { Client } from 'eve/client';

import { PostgresContextStore } from '@deepagents/context';
import { deepagentsChannel } from '@deepagents/eve/channel';
import { SessionMirror } from '@deepagents/eve/mirror';
import { PostgresDeletedConversationStore } from '@deepagents/sessions';

import { pool } from '../lib/database.ts';
import { marks } from '../lib/marks.ts';
import { operator } from '../lib/operator.ts';

const env = process.env;

const client = new Client({
  baseUrl: `http://127.0.0.1:${env.PORT ?? 3000}`,
  auth: { basic: operator },
});

/** The person's chats, on today's session routes; every schedule occurrence starts a new one for its creator. */
export default deepagentsChannel({
  pool,
  mirror: async () =>
    SessionMirror.open({
      pool,
      client,
      store: await PostgresContextStore.open({ pool }),
      tombstones: await PostgresDeletedConversationStore.open({ pool }),
    }),
  client,
  marks,
  auth: [
    httpBasic({
      username: env.SCHEDULES_USER ?? 'local',
      password: env.SCHEDULES_PASSWORD ?? '',
    }),
  ],
});
