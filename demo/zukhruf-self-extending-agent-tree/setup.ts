import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import pg from 'pg';

import { ContextStore } from '@deepagents/context';
import { SessionMirror } from '@deepagents/eve/mirror';
import { regenerateMarksDeclaration } from '@deepagents/eve/regenerate';
import { PostgresDeletedConversationStore } from '@deepagents/sessions';
import { PostgresMailboxStore } from '@deepagents/team';

/*
 * Ledger (#8799, strike 3, extraction tracked by #9065): the source is
 * demo/zukhruf-research-bot/setup.ts, itself a copy of
 * demo/zukhruf-schedules/setup.ts. This copy is one of several that are
 * identical to the research-bot's apart from their ledgers. Mirror every fix
 * in every copy and name them in the commit.
 */
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 1,
});
try {
  const queryable = new NodePostgresQueryable(pool);
  await new ContextStore(
    new PostgresDatabase(queryable, { schema: 'public' }),
  ).provision();
  for (const declaration of [
    SessionMirror.declaration(),
    PostgresDeletedConversationStore.declaration(),
    regenerateMarksDeclaration(),
    PostgresMailboxStore.declaration(),
  ]) {
    await declaration.apply(queryable, { rows: 'keep' });
  }
} finally {
  await pool.end();
}
