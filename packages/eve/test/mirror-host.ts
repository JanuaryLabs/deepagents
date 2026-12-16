import { PostgresStore } from '@zukhruf/mutex/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/postgres';
import { Client } from 'eve/client';
import pg from 'pg';

import { PostgresContextStore } from '@deepagents/context';
import { SessionMirror } from '@deepagents/eve/mirror';
import { regenerateMarksDeclaration } from '@deepagents/eve/regenerate';
import { PostgresDeletedConversationStore } from '@deepagents/sessions';

import { credentials } from './eve-app.ts';

/**
 * How the eve tests host the mirror in the test process, as a host does:
 * the tables applied, the mirror opened, and its leader run until disposal.
 * Extracted at the third test file that needs them (#8799 step 4b-c).
 */

/**
 * A pool on the test's database with the mirror's, the chat store's, the
 * tombstones' and the regenerate marks' tables and the lock's sequence,
 * ended on disposal.
 */
export async function mirrorPool(connectionString: string) {
  const pool = new pg.Pool({ connectionString, max: 4 });
  const queryable = new NodePostgresQueryable(pool);
  for (const declaration of [
    SessionMirror.declaration(),
    PostgresContextStore.declaration(),
    PostgresDeletedConversationStore.declaration(),
    regenerateMarksDeclaration(),
  ]) {
    await declaration.apply(queryable, { rows: 'keep' });
  }
  await PostgresStore.install(queryable);
  return Object.assign(pool, {
    async [Symbol.asyncDispose]() {
      await pool.end();
    },
  });
}

export async function openMirror(pool: pg.Pool, client: Client) {
  return SessionMirror.open({
    pool,
    client,
    store: await PostgresContextStore.open({ pool }),
    tombstones: await PostgresDeletedConversationStore.open({ pool }),
  });
}

export function eveClient(origin: string) {
  return new Client({ baseUrl: origin, auth: { basic: credentials } });
}

/** `mirror.run` in this process until disposal. */
export function running(mirror: SessionMirror) {
  const stop = new AbortController();
  const run = mirror.run(stop.signal);
  return {
    run,
    async [Symbol.asyncDispose]() {
      stop.abort();
      await run.catch(() => undefined);
    },
  };
}
