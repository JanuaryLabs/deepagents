import { PostgresStore } from '@zukhruf/mutex/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/postgres';
import { waitFor } from '@zukhruf/testing/async';
import { Client } from 'eve/client';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';

import {
  RetentionNotDefaultError,
  SessionMirror,
} from '@deepagents/eve/mirror';
import type { ConversationStatusEvent } from '@deepagents/sessions';

import {
  builtApp,
  credentials,
  node,
  startedEve,
  worldDatabase,
  worldEnv,
} from './eve-app.ts';

/** A pool on the test's database, with the mirror's tables and the leader lock installed, ended on disposal. */
async function mirrorPool(connectionString: string) {
  const pool = new pg.Pool({ connectionString, max: 4 });
  const queryable = new NodePostgresQueryable(pool);
  await SessionMirror.declaration().apply(queryable, { rows: 'keep' });
  await PostgresStore.install(queryable);
  return Object.assign(pool, {
    async [Symbol.asyncDispose]() {
      await pool.end();
    },
  });
}

function eveClient(origin: string) {
  return new Client({ baseUrl: origin, auth: { basic: credentials } });
}

/** A mirror host process on its own pool, ready once it runs. */
function mirrorProcess(
  connectionString: string,
  origin: string,
  signal: AbortSignal,
) {
  return node([join(import.meta.dirname, 'mirror-process.ts')], {
    ...process.env,
    TEST_MIRROR_URL: connectionString,
    TEST_EVE_ORIGIN: origin,
    TEST_EVE_PASSWORD: credentials.password,
  }).start({ ready: { line: /mirror running/ }, signal });
}

/** The positions of a session's stream, as a fresh full read gives them. */
async function streamPositions(client: Client, sessionId: string) {
  return Array.fromAsync(
    client.sessions.attach(sessionId).stream({ startIndex: 0, follow: false }),
    (event) => `${event.meta.position.line}:${event.meta.position.index}`,
  );
}

async function mirroredPositions(pool: pg.Pool, sessionId: string) {
  const { rows } = await pool.query<{ position: string }>(
    `SELECT line || ':' || idx AS position FROM eve_mirror_lines
      WHERE session_id = $1 ORDER BY line, idx`,
    [sessionId],
  );
  return rows.map((row) => row.position);
}

test('the mirror loses and repeats no event when its leader is killed mid-turn and another process takes over', async (t) => {
  await using database = await worldDatabase(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using app = await builtApp(
    { overlays: ['mirror-fixture'], prewarm: false, env },
    t.signal,
  );
  await using eve = await startedEve(app.path, env, t.signal);
  await using pool = await mirrorPool(database.connectionString);
  const client = eveClient(eve.origin);
  await using mirror = await SessionMirror.open({ pool, client });
  const feed = new AbortController();
  const events: ConversationStatusEvent[] = [];
  const reading = (async () => {
    for await (const event of mirror.subscribe(feed.signal)) events.push(event);
  })();
  try {
    const conversation = { chatId: 'chat-1', userId: 'alice' };
    const { session } = await client.sessions.create();
    await mirror.register({ sessionId: session.id, conversation });

    await using first = await mirrorProcess(
      database.connectionString,
      eve.origin,
      t.signal,
    );
    await session.send('slow one');
    await waitFor(async () => assert.equal(events.length, 1), {
      signal: t.signal,
    });
    first.signal('SIGKILL');
    await first.ended;

    await using second = await mirrorProcess(
      database.connectionString,
      eve.origin,
      t.signal,
    );
    await waitFor(async () => assert.equal(events.length, 2), {
      signal: t.signal,
    });
    await session.send('slow two');
    await waitFor(async () => assert.equal(events.length, 4), {
      signal: t.signal,
    });
    const truth = await streamPositions(client, session.id);
    await waitFor(
      async () =>
        assert.deepEqual(await mirroredPositions(pool, session.id), truth),
      { signal: t.signal },
    );
    t.diagnostic(`lines mirrored: ${truth.length}`);

    const active = { type: 'active', activeFlags: [] } as const;
    const idle = { type: 'idle' } as const;
    assert.deepEqual(
      events,
      [active, idle, active, idle].map((status) => ({
        type: 'change',
        conversation,
        status,
      })),
    );
  } finally {
    feed.abort();
    await reading.catch((error: unknown) => {
      if (!feed.signal.aborted) throw error;
    });
  }
});

test('the mirror refuses a session whose agent keeps its run data for no time', async (t) => {
  await using database = await worldDatabase(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using app = await builtApp(
    { overlays: ['retention-fixture'], prewarm: false, env },
    t.signal,
  );
  await using eve = await startedEve(app.path, env, t.signal);
  await using pool = await mirrorPool(database.connectionString);
  const client = eveClient(eve.origin);
  await using mirror = await SessionMirror.open({ pool, client });

  const { session } = await client.sessions.create();

  await assert.rejects(
    mirror.register({
      sessionId: session.id,
      conversation: { chatId: 'chat-2', userId: 'bob' },
    }),
    (error: unknown) =>
      error instanceof RetentionNotDefaultError &&
      error.sessionId === session.id &&
      error.retention === '0',
  );
});
