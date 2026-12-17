import { NodePostgresQueryable } from '@zukhruf/sql/postgres';
import { waitFor } from '@zukhruf/testing/async';
import { type UIMessage, isTextUIPart } from 'ai';
import type { ClientSession } from 'eve/client';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { z } from 'zod';

import { buildEveApp, worldDatabase } from '@deepagents/eve-testing';
import { scheduleDeclaration } from '@deepagents/eve/schedules';

import { credentials, facts, fixture, settled, worldEnv } from './eve-app.ts';
import { eveClient, mirrorPool, openMirror, running } from './mirror-host.ts';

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

/** A tool's result as the scripted model replies it: `RESULT <output>`. */
function result(reply: string): unknown {
  assert.match(reply, /^RESULT /);
  const output: unknown = JSON.parse(reply.slice('RESULT '.length));
  assert.ok(typeof output === 'object' && output !== null);
  return 'value' in output ? output.value : output;
}

function cmd(tool: string, input: Record<string, unknown>): string {
  return `CMD ${tool} ${JSON.stringify(input)}`;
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
  assert.ok(
    typeof created === 'object' &&
      created !== null &&
      'name' in created &&
      typeof created.name === 'string',
    JSON.stringify(created),
  );
  return created.name;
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

/** Waits past the next minute boundary, so every-minute schedules have had a firing. */
async function pastNextMinute(): Promise<void> {
  await delay(60_000 - (Date.now() % 60_000) + 5_000);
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
  await pastNextMinute();
  assert.equal((await db.runs('dynamic')).length, before);
  assert.ok((await db.runs('static')).length > 0);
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
      const [run] = await db.runs('dynamic');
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
  // delivery target, so it claims nothing, past the holder's lease too.
  await using other = await app.serve(base, t.signal);
  holder.signal('SIGKILL', { to: 'group' });
  await holder.ended.catch(() => undefined);
  await delay(20_000);
  assert.deepEqual(await deliveries(), [first]);

  // Its first operation, which only it can run now, hands it the target.
  const listed = await manage(other.origin, tools.list, {}, t.signal);
  assert.ok(
    typeof listed === 'object' && listed !== null && 'data' in listed,
    JSON.stringify(listed),
  );
  assert.deepEqual(
    Array.isArray(listed.data) && listed.data.map(scheduleName),
    [name],
  );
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

/** Sends `message` as grace's next message in the chat, and resolves with the answer, once the chat holds `messages` of them. */
async function composerTurn(
  origin: string,
  chatId: string,
  message: string,
  messages: number,
  signal: AbortSignal,
): Promise<string> {
  const response = await fetch(`${origin}/session/${chatId}`, {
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
    fixture('channel-fixture', 'schedules-fixture'),
    {
      env,
      // eve opens only a sandbox its build prepared: channel-fixture's just-bash one.
      skipSandboxPrewarm: false,
      signal: t.signal,
    },
  );
  await using eve = await app.serve(env, t.signal);
  await using mirror = await openMirror(pool, eveClient(eve.origin));
  await using _running = running(mirror);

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
