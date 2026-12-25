import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { type UIMessage, isTextUIPart } from 'ai';
import type { ClientSession } from 'eve/client';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { z } from 'zod';

import { buildEveApp, worldDatabase } from '@deepagents/eve-testing';
import { cmd, result } from '@deepagents/eve-testing/model';
import { scheduleDeclaration } from '@deepagents/eve/schedules';

import {
  credentials,
  endedFacts,
  facts,
  fixture,
  newSessions,
  settled,
  worldEnv,
} from '../src/testing/eve-app.fixture.ts';
import {
  eveClient,
  mirrorPool,
  openMirror,
} from '../src/testing/mirror-host.fixture.ts';
import {
  heldWrites,
  killedWithConnections,
  lockWaiters,
} from '../src/testing/postgres-locks.fixture.ts';

const tools = {
  create: 'schedule__reminders__create',
  list: 'schedule__reminders__list',
  invoke: 'schedule__reminders__invoke',
  delete: 'schedule__reminders__delete',
};

const everyMinute = { type: 'cron', cron: '* * * * *' } as const;

interface Run {
  readonly kind: 'dynamic' | 'static' | 'chat';
  readonly execution_id: string;
  readonly port: string;
  readonly session_id: string;
}

/*
 * `turn`, `result` and `cmd` copy (strike 2) the helpers of
 * test/team.integration.test.ts; mirror a fix in both files.
 */

/** Sends `text` as the session's next turn and resolves with that turn's last reply. */
async function turn(
  origin: string,
  session: ClientSession,
  text: string,
  signal: AbortSignal,
): Promise<string> {
  const before = settled(await facts(origin, session.id)).length;
  await session.send(text);
  const all = await waitFor(
    async () => {
      const read = await facts(origin, session.id);
      assert.equal(settled(read).length, before + 1);
      return read;
    },
    { signal },
  );
  const reply = all.filter((fact) => fact.type === 'content.completed').at(-1)
    ?.data.value;
  assert.equal(typeof reply, 'string');
  return String(reply);
}

/** Runs one schedule tool on the eve process at `origin`, in a session of its own. */
async function manage(
  origin: string,
  tool: string,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  const { session } = await eveClient(origin).sessions.create();
  return result(await turn(origin, session, cmd(tool, input), signal));
}

function scheduleName(created: unknown): string {
  return z.object({ name: z.string() }).parse(created).name;
}

/** A database with the world's and the provider's tables, and the table the fixture records each run in. */
async function schedulesDatabase(signal: AbortSignal) {
  const database = await worldDatabase(signal);
  const pool = new pg.Pool({
    connectionString: database.connectionString,
    max: 2,
  });
  await scheduleDeclaration().apply(new NodePostgresQueryable(pool), {
    rows: 'keep',
  });
  await pool.query(
    `CREATE TABLE schedule_runs (
       kind TEXT NOT NULL,
       execution_id TEXT NOT NULL,
       port TEXT NOT NULL,
       session_id TEXT NOT NULL
     )`,
  );
  return {
    database,
    pool,
    async runs(kind: Run['kind']): Promise<Run[]> {
      const { rows } = await pool.query<Run>(
        'SELECT kind, execution_id, port, session_id FROM schedule_runs WHERE kind = $1',
        [kind],
      );
      return rows;
    },
    async [Symbol.asyncDispose]() {
      await pool.end();
      await database[Symbol.asyncDispose]();
    },
  };
}

/** The id of the schedule whose clock made `run`, from its execution id `<schedule id>@<instant>`. */
function firedSchedule(run: Run): string | undefined {
  return run.execution_id.split('@').at(0);
}

test('a schedule created through the provider fires on its own clock and on invoke, until it is deleted; without EVE_SCHEDULES_DISABLED the authored schedule runs too', async (t) => {
  await using db = await schedulesDatabase(t.signal);
  const env = worldEnv(db.database.connectionString, {});
  await using app = await buildEveApp(fixture('schedules-fixture'), {
    env,
    skipSandboxPrewarm: true,
    signal: t.signal,
  });
  await using eve = await app.serve(env, t.signal);

  const name = scheduleName(
    await manage(
      eve.origin,
      tools.create,
      {
        name: 'stretch',
        expression: everyMinute,
        payload: { task: 'stretch' },
      },
      t.signal,
    ),
  );
  assert.match(name, /^stretch--/);

  await manage(eve.origin, tools.invoke, { name }, t.signal);
  const firstRun = (pattern: RegExp) =>
    waitFor(
      async () => {
        const run = (await db.runs('dynamic')).find(({ execution_id }) =>
          pattern.test(execution_id),
        );
        assert.ok(run);
        return run;
      },
      { signal: t.signal, interval: 500 },
    );
  const invoked = await firstRun(/^manual_/);
  const fired = await firstRun(
    /^pg_.+@\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/,
  );
  assert.notEqual(fired.session_id, invoked.session_id);

  assert.deepEqual(await manage(eve.origin, tools.delete, { name }, t.signal), {
    deleted: true,
  });
  const before = (await db.runs('dynamic')).length;
  // Both schedules are due at the next minute, and one transaction makes the
  // occurrences of every due schedule: once another one has fired and no
  // occurrence is left to deliver, the deleted one would have run too.
  await manage(
    eve.origin,
    tools.create,
    { name: 'witness', expression: everyMinute, payload: { task: 'witness' } },
    t.signal,
  );
  const witnessed = await waitFor(
    async () => {
      const run = (await db.runs('dynamic')).find(
        (each) =>
          each.execution_id.startsWith('pg_') &&
          firedSchedule(each) !== firedSchedule(fired),
      );
      assert.ok(run);
      return run;
    },
    { signal: t.signal, interval: 500 },
  );
  await waitFor(
    async () => {
      const { rows } = await db.pool.query(
        'SELECT execution_id FROM public.eve_schedule_occurrences',
      );
      assert.deepEqual(rows, []);
    },
    { signal: t.signal, interval: 500 },
  );
  assert.equal(
    (await db.runs('dynamic')).filter(
      (run) => firedSchedule(run) !== firedSchedule(witnessed),
    ).length,
    before,
  );
  await waitFor(async () => assert.ok((await db.runs('static')).length > 0), {
    signal: t.signal,
    interval: 500,
  });
});

test("after a SIGKILL of the replica delivering an occurrence, another replica delivers it again into the same session, once it holds eve's delivery target; with EVE_SCHEDULES_DISABLED=1 no replica runs the authored schedule", async (t) => {
  await using db = await schedulesDatabase(t.signal);
  const base = worldEnv(db.database.connectionString, {
    EVE_SCHEDULES_DISABLED: '1',
  });
  await using app = await buildEveApp(fixture('schedules-fixture'), {
    env: base,
    skipSandboxPrewarm: true,
    signal: t.signal,
  });
  await using holder = await app.serve(
    { ...base, TEST_SCHEDULES_HANG: '1' },
    t.signal,
  );

  const name = scheduleName(
    await manage(
      holder.origin,
      tools.create,
      { name: 'water', expression: everyMinute, payload: { task: 'water' } },
      t.signal,
    ),
  );
  const first = await waitFor(
    async () => {
      const run = (await db.runs('dynamic')).at(0);
      assert.ok(run);
      return run;
    },
    { signal: t.signal, interval: 500 },
  );
  assert.equal(first.port, String(holder.port));
  const deliveries = async () =>
    (await db.runs('dynamic')).filter(
      (run) => run.execution_id === first.execution_id,
    );

  // A replica that has served no operation of the collection holds no
  // delivery target, so it claims nothing, even 5 s after the holder's lease ended.
  await using other = await app.serve(base, t.signal);
  holder.signal('SIGKILL', { to: 'group' });
  await holder.ended.catch(() => undefined);
  await waitFor(
    async () => {
      const { rows } = await db.pool.query<{ unclaimed: boolean }>(
        `SELECT lease_until < clock_timestamp() - interval '5 seconds' AS unclaimed
           FROM public.eve_schedule_occurrences WHERE execution_id = $1`,
        [first.execution_id],
      );
      assert.deepEqual(rows, [{ unclaimed: true }]);
    },
    { signal: t.signal, interval: 500 },
  );
  assert.deepEqual(await deliveries(), [first]);

  // Its first operation, which only it can run now, hands it the target.
  const listed = await manage(other.origin, tools.list, {}, t.signal);
  const { data } = z.object({ data: z.array(z.unknown()) }).parse(listed);
  assert.deepEqual(data.map(scheduleName), [name]);
  const again = await waitFor(
    async () => {
      const runs = await deliveries();
      assert.equal(runs.length, 2);
      return runs;
    },
    { signal: t.signal, interval: 500 },
  );
  assert.equal(again[1]?.port, String(other.port));
  assert.equal(again[1]?.session_id, first.session_id);

  assert.deepEqual(await db.runs('static'), []);
});

/*
 * `basic`, `composerTurn`, `chat` and `history` copy (strike 2) what
 * test/channel.integration.test.ts does with `basic`, `post`, `readSchema`
 * and `history`; mirror a fix in both files.
 */

/** The basic credentials of a person the deepagents channel admits. */
function basic(user: 'grace' | 'mallory') {
  return `Basic ${Buffer.from(`${user}:${credentials.password}`).toString('base64')}`;
}

const chatSchema = z.looseObject({ messages: z.array(z.custom<UIMessage>()) });
const historySchema = z.array(z.looseObject({ chatId: z.string() }));

/** A chat as `GET /session/:sessionId` reads it to its owner. */
async function chat(origin: string, chatId: string) {
  const response = await fetch(`${origin}/session/${chatId}`, {
    headers: { authorization: basic('grace') },
  });
  assert.equal(response.status, 200, await response.clone().text());
  return chatSchema.parse(await response.json());
}

function text(message: UIMessage | undefined): string {
  return (message?.parts ?? [])
    .filter(isTextUIPart)
    .map((part) => part.text)
    .join('');
}

/** Posts `message` as grace's next message in the chat. */
function sent(
  origin: string,
  chatId: string,
  message: string,
): Promise<Response> {
  return fetch(`${origin}/session/${chatId}`, {
    method: 'POST',
    headers: {
      authorization: basic('grace'),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      sessionId: chatId,
      message: {
        id: randomUUID(),
        role: 'user',
        parts: [{ type: 'text', text: message }],
      },
      trigger: 'submit-message',
    }),
  });
}

/** Sends `message` as grace's next message in the chat, and resolves with the answer, once the chat holds `messages` of them. */
async function composerTurn(
  origin: string,
  chatId: string,
  message: string,
  messages: number,
  signal: AbortSignal,
): Promise<string> {
  const response = await sent(origin, chatId, message);
  assert.equal(response.status, 202, await response.clone().text());
  const read = await waitFor(
    async () => {
      const current = await chat(origin, chatId);
      assert.equal(current.messages.length, messages);
      assert.match(text(current.messages.at(-1)), /^RESULT /);
      return current;
    },
    { signal, interval: 500 },
  );
  return text(read.messages.at(-1));
}

/** The chat ids `GET /history` lists to `user`. */
async function history(origin: string, user: 'grace' | 'mallory') {
  const response = await fetch(`${origin}/history`, {
    headers: { authorization: basic(user) },
  });
  assert.equal(response.status, 200, await response.clone().text());
  return historySchema.parse(await response.json()).map((item) => item.chatId);
}

test("a schedule run that targets the deepagents channel starts a chat in its creator's history with the scheduled message and its answer, and a redelivery of the occurrence reaches the same chat", async (t) => {
  await using db = await schedulesDatabase(t.signal);
  await using pool = await mirrorPool(db.database.connectionString);
  const env = worldEnv(db.database.connectionString, {});
  await using app = await buildEveApp(
    fixture('channel-fixture', 'schedules-fixture', 'mirror-leader-fixture'),
    {
      env,
      // eve opens only a sandbox its build prepared: channel-fixture's just-bash one.
      skipSandboxPrewarm: false,
      signal: t.signal,
    },
  );
  await using eve = await app.serve(env, t.signal);
  await using mirror = await openMirror(pool, eveClient(eve.origin));

  const composer = randomUUID();
  const name = scheduleName(
    result(
      await composerTurn(
        eve.origin,
        composer,
        cmd('schedule__chats__create', {
          name: 'water',
          expression: { type: 'cron', cron: '0 0 1 1 *' },
          payload: { task: 'water' },
        }),
        2,
        t.signal,
      ),
    ),
  );
  await composerTurn(
    eve.origin,
    composer,
    cmd('schedule__chats__invoke', { name }),
    4,
    t.signal,
  );

  const runs = await waitFor(
    async () => {
      const recorded = await db.runs('chat');
      assert.equal(recorded.length, 2);
      return recorded;
    },
    { signal: t.signal, interval: 500 },
  );
  assert.equal(runs[0]?.execution_id, runs[1]?.execution_id);
  assert.equal(runs[0]?.session_id, runs[1]?.session_id);

  const scheduled = await waitFor(
    async () => {
      const chats = (await history(eve.origin, 'grace')).filter(
        (chatId) => chatId !== composer,
      );
      assert.equal(chats.length, 1, JSON.stringify(chats));
      const [chatId = ''] = chats;
      const read = await chat(eve.origin, chatId);
      assert.deepEqual(
        read.messages.map((message) => [message.role, text(message)]),
        [
          ['user', 'remind water'],
          ['assistant', 'ok'],
        ],
      );
      return chatId;
    },
    { signal: t.signal, interval: 500 },
  );
  assert.deepEqual(
    (await history(eve.origin, 'grace')).sort(),
    [composer, scheduled].sort(),
  );
  assert.deepEqual(await history(eve.origin, 'mallory'), []);
});

/**
 * An eve app whose schedules start chats on the deepagents channel, with the
 * mirror's leader in the eve process and `overlays` copied over it.
 */
async function chatsApp(signal: AbortSignal, ...overlays: string[]) {
  const resources = new AsyncDisposableStack();
  try {
    const db = resources.use(await schedulesDatabase(signal));
    const pool = resources.use(await mirrorPool(db.database.connectionString));
    const env = worldEnv(db.database.connectionString, {
      EVE_SCHEDULES_DISABLED: '1',
    });
    const app = resources.use(
      await buildEveApp(
        fixture(
          'channel-fixture',
          'schedules-fixture',
          'mirror-leader-fixture',
          ...overlays,
        ),
        // eve opens only a sandbox its build prepared: channel-fixture's just-bash one.
        { env, skipSandboxPrewarm: false, signal },
      ),
    );
    const eve = resources.use(await app.serve(env, signal));
    const moved = resources.move();
    return {
      origin: eve.origin,
      eve,
      db,
      pool,
      /** Starts the built app again on the same port, for a test that killed `eve`. */
      restart: () =>
        app
          .command(eve.port, env)
          .start({ ready: { line: /Listening on/ }, signal }),
      async [Symbol.asyncDispose]() {
        await moved.disposeAsync();
      },
    };
  } catch (error) {
    await resources.disposeAsync();
    throw error;
  }
}

/** Creates grace's `water` schedule from the chat `composer` and resolves with its name. */
async function waterSchedule(
  origin: string,
  composer: string,
  signal: AbortSignal,
): Promise<string> {
  return scheduleName(
    result(
      await composerTurn(
        origin,
        composer,
        cmd('schedule__chats__create', {
          name: 'water',
          expression: { type: 'cron', cron: '0 0 1 1 *' },
          payload: { task: 'water' },
        }),
        2,
        signal,
      ),
    ),
  );
}

/**
 * The attempts of each occurrence still kept once every one has had its
 * second attempt: none when the provider dropped it.
 */
async function keptAfterSecondAttempt(
  pool: pg.Pool,
  signal: AbortSignal,
): Promise<number[]> {
  return waitFor(
    async () => {
      const { rows } = await pool.query<{ attempts: number; waits: boolean }>(
        `SELECT attempts, holder IS NULL AS waits
           FROM public.eve_schedule_occurrences`,
      );
      assert.ok(
        rows.every(({ attempts, waits }) => attempts >= 2 && waits),
        JSON.stringify(rows),
      );
      return rows.map(({ attempts }) => attempts);
    },
    { signal, interval: 100 },
  );
}

/** grace's one chat besides `composer`, once it is in her history. */
async function startedChat(
  origin: string,
  composer: string,
  signal: AbortSignal,
): Promise<string> {
  return waitFor(
    async () => {
      const chats = (await history(origin, 'grace')).filter(
        (chatId) => chatId !== composer,
      );
      assert.equal(chats.length, 1, JSON.stringify(chats));
      return chats[0] ?? '';
    },
    { signal },
  );
}

test('a redelivered occurrence whose chat its owner deleted meanwhile starts no eve session, and the provider drops it at that attempt', async (t) => {
  await using app = await chatsApp(t.signal);
  const composer = randomUUID();
  const name = await waterSchedule(app.origin, composer, t.signal);

  let before: string[];
  {
    // The first attempt sends and registers the chat, then waits to record
    // its run; it fails once it has.
    await using _held = await heldWrites(app.db.pool, 'schedule_runs');
    await composerTurn(
      app.origin,
      composer,
      cmd('schedule__chats__invoke', { name }),
      4,
      t.signal,
    );
    const chatId = await startedChat(app.origin, composer, t.signal);
    const deleted = await fetch(`${app.origin}/session/${chatId}`, {
      method: 'DELETE',
      headers: { authorization: basic('grace') },
    });
    assert.equal(deleted.status, 204, await deleted.clone().text());
    before = await newSessions(app.pool);
  }

  const kept = await keptAfterSecondAttempt(app.pool, t.signal);
  assert.deepStrictEqual(
    {
      kept,
      started: await newSessions(app.pool, before),
      attempts: (await app.db.runs('chat')).length,
      history: await history(app.origin, 'grace'),
    },
    { kept: [], started: [], attempts: 1, history: [composer] },
  );
  assert.match(
    app.eve.stderrTail(),
    /Delivering schedule occurrence manual_\S+ failed on attempt 2: /,
  );
});

test('a redelivered occurrence whose eve session has ended while its chat stays ends the session it starts, and the provider drops it at that attempt', async (t) => {
  await using app = await chatsApp(t.signal);
  const composer = randomUUID();
  const name = await waterSchedule(app.origin, composer, t.signal);

  let before: string[];
  let chatId: string;
  {
    await using _held = await heldWrites(app.db.pool, 'schedule_runs');
    await composerTurn(
      app.origin,
      composer,
      cmd('schedule__chats__invoke', { name }),
      4,
      t.signal,
    );
    chatId = await startedChat(app.origin, composer, t.signal);
    await using mirror = await openMirror(app.pool, eveClient(app.origin));
    const { sessionId } = await mirror.session({ chatId, userId: 'grace' });
    await eveClient(app.origin).sessions.attach(sessionId).end();
    await endedFacts(app.origin, sessionId, t.signal);
    before = await newSessions(app.pool);
  }

  const kept = await keptAfterSecondAttempt(app.pool, t.signal);
  const started = await newSessions(app.pool, before);
  assert.deepStrictEqual(
    {
      kept,
      started: started.length,
      history: (await history(app.origin, 'grace')).toSorted(),
    },
    { kept: [], started: 1, history: [composer, chatId].toSorted() },
  );
  await endedFacts(app.origin, started[0] ?? '', t.signal);
});

test('an occurrence whose process died after its send and before the chat was registered is delivered again into the same session, as one chat', async (t) => {
  await using app = await chatsApp(t.signal);
  const composer = randomUUID();
  const name = await waterSchedule(app.origin, composer, t.signal);
  const before = await newSessions(app.pool);

  let started: string[];
  {
    await using _held = await heldWrites(app.pool, 'eve_mirror_sessions');
    // The leader waits for the lock too, so the read never shows this turn.
    const invoked = await sent(
      app.origin,
      composer,
      cmd('schedule__chats__invoke', { name }),
    );
    assert.equal(invoked.status, 202, await invoked.clone().text());
    started = await waitFor(
      async () => {
        const runs = await newSessions(app.pool, before);
        assert.equal(runs.length, 1);
        assert.equal(await lockWaiters(app.pool, 'eve-channel'), 1);
        return runs;
      },
      { signal: t.signal },
    );
    await killedWithConnections(app.eve, app.pool, t.signal);
  }

  await using restarted = await app.restart();
  assert.match(restarted.readyLine, /Listening on/);
  // A replica claims occurrences once it has served a schedule operation.
  await composerTurn(
    app.origin,
    composer,
    cmd('schedule__chats__list', {}),
    6,
    t.signal,
  );
  await waitFor(
    async () => {
      const { rows } = await app.pool.query(
        'SELECT execution_id FROM public.eve_schedule_occurrences',
      );
      assert.deepEqual(rows, []);
    },
    { signal: t.signal, interval: 500 },
  );
  const chatId = await startedChat(app.origin, composer, t.signal);
  await using mirror = await openMirror(app.pool, eveClient(app.origin));
  const { sessionId } = await mirror.session({ chatId, userId: 'grace' });
  assert.deepStrictEqual(
    {
      started: await newSessions(app.pool, before),
      delivered: (await app.db.runs('chat')).map((run) => run.session_id),
      registered: sessionId,
    },
    {
      started,
      delivered: [started[0], started[0]],
      registered: started[0],
    },
  );
});

/** Sends "hello" to the deepagents channel from the fixture's `sender` channel, as `auth`. */
async function sentAs(
  origin: string,
  auth: {
    readonly attributes: Record<string, string>;
    readonly authenticator: string;
    readonly principalId: string;
    readonly principalType: string;
  } | null,
) {
  const response = await fetch(`${origin}/sender`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ auth, message: 'hello' }),
  });
  return { status: response.status, body: await response.json() };
}

test("the channel refuses a chat for no sender and for eve's own app identity, and starts no session for either", async (t) => {
  await using app = await chatsApp(t.signal);
  const before = await newSessions(app.pool);

  const nobody = await sentAs(app.origin, null);
  const theApp = await sentAs(app.origin, {
    attributes: {},
    authenticator: 'app',
    principalId: 'eve:app',
    principalType: 'runtime',
  });

  const { rows: chats } = await app.pool.query(
    'SELECT user_id FROM eve_mirror_sessions',
  );
  const refusal = {
    status: 409,
    body: { refusal: 'ReceiveRefusedError', cause: null },
  };
  assert.deepStrictEqual(
    { nobody, theApp, started: await newSessions(app.pool, before), chats },
    { nobody: refusal, theApp: refusal, started: [], chats: [] },
  );
});

test('the channel refuses a chat on an agent that keeps its run data for no time, and ends the session it started', async (t) => {
  await using app = await chatsApp(t.signal, 'retention-fixture');
  const before = await newSessions(app.pool);

  const grace = await sentAs(app.origin, {
    attributes: {},
    authenticator: 'http-basic',
    principalId: 'grace',
    principalType: 'user',
  });

  assert.deepStrictEqual(grace, {
    status: 409,
    body: { refusal: 'ReceiveRefusedError', cause: 'RetentionNotDefaultError' },
  });
  const [started = ''] = await newSessions(app.pool, before);
  await waitFor(
    async () => {
      const { rows } = await app.pool.query(
        'SELECT status FROM workflow.workflow_runs WHERE id = $1',
        [started],
      );
      assert.deepStrictEqual(rows, [{ status: 'completed' }]);
    },
    { signal: t.signal },
  );
});
