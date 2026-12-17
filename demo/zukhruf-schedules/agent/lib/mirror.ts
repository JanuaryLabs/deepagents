import pMemoize from 'p-memoize';

import { SessionMirror, operatorClient } from '@deepagents/eve/mirror';

import { pool } from './database.ts';
import { operator } from './operator.ts';

/** The mirror's operator client, on this process's own eve routes. */
export const client = operatorClient(
  operator,
  `http://127.0.0.1:${process.env.PORT ?? 3000}`,
);

/** One mirror for the channel and the leader, opened on first use. */
export const mirror = pMemoize(() => SessionMirror.open({ pool, client }));
