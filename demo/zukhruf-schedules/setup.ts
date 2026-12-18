import { PostgresStore } from '@zukhruf/mutex/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/postgres';
import pg from 'pg';

import { PostgresContextStore } from '@deepagents/context';
import { SessionMirror } from '@deepagents/eve/mirror';
import { regenerateMarksDeclaration } from '@deepagents/eve/regenerate';
import { scheduleDeclaration } from '@deepagents/eve/schedules';
import { PostgresDeletedConversationStore } from '@deepagents/sessions';

/*
 * Ledger (#8799, strike 3, extraction tracked by #9065): this is the source of
 * demo/zukhruf-research-bot/setup.ts, which applies the team's mailboxes in
 * place of the schedules, and of its copies
 * demo/zukhruf-durable-turns/setup.ts and demo/zukhruf-group-chat/setup.ts.
 * Mirror every fix in all four copies and name them in the commit.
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
    scheduleDeclaration(),
  ]) {
    await declaration.apply(queryable, { rows: 'keep' });
  }
  await PostgresStore.install(queryable);
} finally {
  await pool.end();
}
