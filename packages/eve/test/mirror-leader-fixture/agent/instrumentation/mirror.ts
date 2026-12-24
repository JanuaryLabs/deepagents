import pg from 'pg';

import {
  SessionMirror,
  mirrorInstrumentation,
  operatorClient,
} from '@deepagents/eve/mirror';

const env = process.env;

const pool = new pg.Pool({
  connectionString: env.TEST_WORLD_URL,
  max: 4,
  application_name: `eve-mirror-${env.PORT ?? ''}`,
});

/** The mirror's leader in this eve process, reading the sessions from its own port. */
export default mirrorInstrumentation(() =>
  SessionMirror.open({
    pool,
    client: operatorClient(
      { username: 'test', password: env.TEST_EVE_PASSWORD ?? '' },
      `http://127.0.0.1:${env.PORT ?? ''}`,
    ),
  }),
);
