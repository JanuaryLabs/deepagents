import { PostgresStore } from '@zukhruf/mutex/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/postgres';
import pg from 'pg';

import { PostgresContextStore } from '@deepagents/context';
import { SessionMirror } from '@deepagents/eve/mirror';
import { regenerateMarksDeclaration } from '@deepagents/eve/regenerate';
import { PostgresDeletedConversationStore } from '@deepagents/sessions';
import { PostgresMailboxStore } from '@deepagents/team';

/*
 * Ledger (#8799, strike 3, extraction tracked by #9065): the source is
 * demo/zukhruf-schedules/setup.ts. This copy applies the team's mailboxes in
 * place of the schedules; demo/zukhruf-durable-turns/setup.ts and
 * demo/zukhruf-group-chat/setup.ts are identical to it apart from their
 * ledgers. Mirror every fix in all four copies and name them in the commit.
 */
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 1,
});
try {
  const queryable = new NodePostgresQueryable(pool);
  for (const declaration of [
    SessionMirror.declaration(),
    PostgresContextStore.declaration(),
    PostgresDeletedConversationStore.declaration(),
    regenerateMarksDeclaration(),
    PostgresMailboxStore.declaration(),
  ]) {
    await declaration.apply(queryable, { rows: 'keep' });
  }
  await PostgresStore.install(queryable);
} finally {
  await pool.end();
}
