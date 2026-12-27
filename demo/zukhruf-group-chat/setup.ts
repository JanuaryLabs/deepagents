import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import pg from 'pg';

import { ContextStore } from '@deepagents/context';
import { SessionMirror } from '@deepagents/eve/mirror';
import { regenerateMarksDeclaration } from '@deepagents/eve/regenerate';
import { DeletedConversationStore } from '@deepagents/sessions';
import { MailboxStore } from '@deepagents/team';

/*
 * Ledger (#8799, strike 3, extraction tracked by #9065): the source is
 * demo/zukhruf-research-bot/setup.ts, itself a copy of
 * demo/zukhruf-schedules/setup.ts. This copy, like
 * demo/zukhruf-durable-turns/setup.ts, is identical to the research-bot's
 * apart from its ledger. Mirror every fix in all four copies and name them in
 * the commit.
 */
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 1,
});
try {
  const queryable = new NodePostgresQueryable(pool);
  const database = new PostgresDatabase(queryable, { schema: 'public' });
  await new ContextStore(database).provision();
  await new DeletedConversationStore(database).provision();
  await new MailboxStore(database).provision();
  for (const declaration of [
    SessionMirror.declaration(),
    regenerateMarksDeclaration(),
  ]) {
    await declaration.apply(queryable, { rows: 'keep' });
  }
} finally {
  await pool.end();
}
