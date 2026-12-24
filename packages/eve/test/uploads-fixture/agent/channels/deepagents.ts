import { httpBasic } from 'eve/channels/auth';
import pg from 'pg';
import { z } from 'zod';

import { deepagentsChannel } from '@deepagents/eve/channel';
import { SessionMirror, operatorClient } from '@deepagents/eve/mirror';
import { regenerateMarks } from '@deepagents/eve/regenerate';
import { UPLOAD_MEDIA_TYPES, uploads } from '@deepagents/eve/uploads';

import { docker } from '../lib/environment.ts';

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

/** The media types the test narrows the uploads to, when it names them. */
const mediaType = z.enum(UPLOAD_MEDIA_TYPES);
const mediaTypes =
  env.TEST_UPLOAD_MEDIA_TYPES === undefined
    ? undefined
    : z
        .tuple([mediaType], mediaType)
        .parse(JSON.parse(env.TEST_UPLOAD_MEDIA_TYPES));

export default deepagentsChannel({
  pool,
  mirror: () => SessionMirror.open({ pool, client: operator }),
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
