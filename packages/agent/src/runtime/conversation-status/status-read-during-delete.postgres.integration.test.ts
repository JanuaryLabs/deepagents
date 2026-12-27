import { untilAborted } from '@zukhruf/async';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PgBoss } from 'pg-boss';

import {
  AgentRuntime,
  PostgresAgentStorage,
  defineAgent,
  defineStack,
} from '@deepagents/agent';

import { buildSandbox } from '../../testing/build-sandbox.fixture.ts';
import { textResult } from '../../testing/stream-results.fixture.ts';
import { userTurn } from '../../testing/user-turn.fixture.ts';

const testPostgres = new Postgres({ environment: process.env });

test('a status read while the session delete commits leaves the chat deleted', async (t) => {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  const boss = new PgBoss({ connectionString: database.connectionString });
  boss.on('error', () => {});
  await boss.start();
  resources.defer(() => boss.stop({ graceful: false }));
  const pool = database.pool();
  const storage = resources.use(
    new PostgresAgentStorage({
      database: new PostgresDatabase(new NodePostgresQueryable(pool), {
        schema: 'public',
      }),
      pool,
      boss,
      queue: { pollingIntervalSeconds: 0.5 },
    }),
  );
  await storage.initialize();
  const runtime = resources.use(
    await new AgentRuntime(
      defineAgent({
        name: 'clerk',
        model: new MockLanguageModelV4({
          doStream: async () => textResult('Done.'),
        }),
        sandbox: buildSandbox(),
        instructions: [],
      }),
    ).initialize(defineStack(async () => ({ storage, clock: globalThis }))),
  );
  resources.use(await runtime.work());
  const conversation = { chatId: 'deleted-while-read', userId: 'owner' };
  const turn = await runtime.enqueue(conversation, userTurn('first', 'Hi'));
  await untilAborted(Array.fromAsync(turn.stream), t.signal);

  // Another session holds the chat's branch row, so the delete's cascade
  // waits with the chat row deleted but not yet committed.
  const holder = await pool.connect();
  resources.defer(() => holder.release());
  await holder.query('BEGIN');
  await holder.query(
    'SELECT 1 FROM "public"."branches" WHERE chatId = $1 FOR UPDATE',
    [conversation.chatId],
  );
  const {
    rows: [{ pid: holderPid }],
  } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  const deleting = runtime.deleteSession(conversation);
  deleting.catch(() => {});
  const deleterPid = await waitFor(
    async () => {
      const { rows } = await pool.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity
          WHERE $1 = ANY(pg_blocking_pids(pid)) AND query LIKE 'DELETE FROM%chats%'`,
        [holderPid],
      );
      assert.equal(rows.length, 1, 'the delete waits on the branch row');
      return rows[0].pid;
    },
    { interval: 20, signal: t.signal },
  );

  // The status read sees the chat, as the delete has not committed; it
  // either finishes or waits on the deleting transaction.
  let read: 'pending' | 'settled' = 'pending';
  const reading = runtime
    .observe(conversation)
    .conversationStatus()
    .finally(() => {
      read = 'settled';
    });
  reading.catch(() => {});
  await waitFor(
    async () => {
      if (read === 'settled') return;
      const { rows } = await pool.query(
        'SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
        [deleterPid],
      );
      assert.equal(rows.length, 1, 'the status read waits on the delete');
    },
    { interval: 20, signal: t.signal },
  );

  await holder.query('COMMIT');
  await deleting;
  await reading;

  assert.equal(await storage.store.getChat(conversation.chatId), undefined);
});
