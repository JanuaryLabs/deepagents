import { httpBasic } from 'eve/channels/auth';
import { Client } from 'eve/client';
import pg from 'pg';

import { PostgresContextStore } from '@deepagents/context';
import { deepagentsChannel } from '@deepagents/eve/channel';
import { SessionMirror } from '@deepagents/eve/mirror';
import { regenerateMarks } from '@deepagents/eve/regenerate';
import { type UploadMediaType, uploads } from '@deepagents/eve/uploads';
import { PostgresDeletedConversationStore } from '@deepagents/sessions';

import { docker } from '../lib/environment.ts';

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

/** The media types the test narrows the uploads to, when it names them. */
const mediaTypes: [UploadMediaType, ...UploadMediaType[]] | undefined =
  env.TEST_UPLOAD_MEDIA_TYPES === undefined
    ? undefined
    : JSON.parse(env.TEST_UPLOAD_MEDIA_TYPES);

export default deepagentsChannel({
  pool,
  mirror: async () =>
    SessionMirror.open({
      pool,
      client: operator,
      store: await PostgresContextStore.open({ pool }),
      tombstones: await PostgresDeletedConversationStore.open({ pool }),
    }),
  client: operator,
  marks: regenerateMarks({ pool }),
  auth: [
    httpBasic({ username: 'grace', password }),
    httpBasic({ username: 'mallory', password }),
  ],
  uploads: uploads({
    environment: docker,
    directory: '/workspace/uploads',
    maxBytes: 4096,
    ...(mediaTypes === undefined ? {} : { mediaTypes }),
  }),
});
