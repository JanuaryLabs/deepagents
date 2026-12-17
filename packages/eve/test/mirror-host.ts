import { PostgresStore } from '@zukhruf/mutex/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/postgres';
import type { Client } from 'eve/client';
import pg from 'pg';

import { PostgresContextStore } from '@deepagents/context';
import { SessionMirror, operatorClient } from '@deepagents/eve/mirror';
import { regenerateMarksDeclaration } from '@deepagents/eve/regenerate';
import { PostgresDeletedConversationStore } from '@deepagents/sessions';

import { credentials } from './eve-app.ts';

/**
 * How the eve tests reach the mirror from the test process: the tables
 * applied before an eve app boots, whose processes run the leader
 * (`mirror-leader-fixture`), and a mirror opened to read and register.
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

export function openMirror(pool: pg.Pool, client: Client) {
  return SessionMirror.open({ pool, client });
}

export function eveClient(origin: string) {
  return operatorClient(credentials, origin);
}
