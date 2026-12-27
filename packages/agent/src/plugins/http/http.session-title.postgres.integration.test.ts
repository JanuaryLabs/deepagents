import { PostgresDatabase as ZukhrufPostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { Postgres, type PostgresDatabase } from '@zukhruf/testing/postgres';
import { MockLanguageModelV4 } from 'ai/test';
import { Hono } from 'hono';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { PgBoss } from 'pg-boss';

import {
  AgentRuntime,
  PgBossConversationStatusChangeSource,
  PostgresAgentStorage,
  defineAgent,
  defineStack,
} from '@deepagents/agent';
import { type HttpEnv, http } from '@deepagents/agent/http';

import { buildSandbox } from '../../testing/build-sandbox.fixture.ts';
import { ownerEvents } from '../../testing/owner-events.fixture.ts';
import { textResult } from '../../testing/stream-results.fixture.ts';

/** The storage on the pool of `options`, with its tables in `public`; the runtime initializes it. */
function openPostgresStorage(
  options: Omit<
    Extract<
      ConstructorParameters<typeof PostgresAgentStorage>[0],
      { pool: unknown }
    >,
    'database'
  >,
) {
  return new PostgresAgentStorage({
    ...options,
    database: new ZukhrufPostgresDatabase(
      new NodePostgresQueryable(options.pool),
      { schema: 'public' },
    ),
  });
}

const MOUNT = '/zukhruf/v1';

const testPostgres = new Postgres({ environment: process.env });

/** One process's runtime on the shared database, with its own pg-boss and status hints, served over http as user-1. */
async function postgresHost(
  resources: AsyncDisposableStack,
  database: PostgresDatabase,
) {
  const boss = new PgBoss({ connectionString: database.connectionString });
  boss.on('error', () => {});
  await boss.start();
  resources.defer(() => boss.stop({ graceful: false }));
  const storage = resources.use(
    openPostgresStorage({
      pool: database.pool(),
      boss,
      queue: { pollingIntervalSeconds: 0.5 },
    }),
  );
  const host = resources.use(
    await new AgentRuntime(
      defineAgent({
        name: 'clerk',
        model: new MockLanguageModelV4({
          doStream: async () => textResult('Done.'),
        }),
        sandbox: buildSandbox(),
        instructions: [],
      }),
    ).initialize(
      defineStack(async () => ({
        storage,
        clock: globalThis,
        conversationStatusChanges: new PgBossConversationStatusChangeSource(
          boss,
        ),
      })),
    ),
  );
  const app = new Hono<HttpEnv>();
  app.use(`${MOUNT}/*`, (context, next) => {
    context.set('userId', 'user-1');
    return next();
  });
  app.route(MOUNT, http(host));
  return app;
}

test('GET /events on a second runtime over the same Postgres tells the owner of a rename made on the first runtime', async (t) => {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  const renaming = await postgresHost(resources, database);
  const observing = await postgresHost(resources, database);
  const sessionId = randomUUID();
  const started = await renaming.request(`${MOUNT}/session/${sessionId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      message: {
        id: `message-${randomUUID()}`,
        role: 'user',
        parts: [{ type: 'text', text: 'Renew my passport' }],
      },
      trigger: 'submit-message',
    }),
  });
  assert.equal(started.status, 202);
  // The stream ends when the test ends.
  const events = ownerEvents(
    await observing.request(`${MOUNT}/events`, { signal: t.signal }),
  );
  const ready = (await events.next()).value;

  const renamed = (
    await renaming.request(`${MOUNT}/session/${sessionId}/title`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Trip to Amman' }),
    })
  ).status;
  let event: Record<string, unknown> | undefined;
  for await (const candidate of events) {
    if (candidate.title === undefined) continue;
    event = candidate;
    break;
  }

  assert.deepStrictEqual(
    { ready, renamed, event },
    {
      ready: { type: 'ready' },
      renamed: 204,
      event: {
        type: 'change',
        resource: 'conversation',
        id: sessionId,
        title: 'Trip to Amman',
      },
    },
  );
});
