import { NodePostgresQueryable } from '@zukhruf/sql/postgres';
import { waitFor } from '@zukhruf/testing/async';
import type { ClientSession } from 'eve/client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';

import { scheduleDeclaration } from '@deepagents/eve/schedules';

import {
  builtApp,
  facts,
  settled,
  startedEve,
  worldDatabase,
  worldEnv,
} from './eve-app.ts';
import { eveClient } from './mirror-host.ts';

const tools = {
  create: 'schedule__reminders__create',
  list: 'schedule__reminders__list',
  invoke: 'schedule__reminders__invoke',
  delete: 'schedule__reminders__delete',
};

const everyMinute = { type: 'cron', cron: '* * * * *' } as const;

interface Run {
  readonly kind: 'dynamic' | 'static';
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
  await using app = await builtApp(
    { overlays: ['schedules-fixture'], prewarm: false, env },
    t.signal,
  );
  await using eve = await startedEve(app.path, env, t.signal);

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
  await using app = await builtApp(
    { overlays: ['schedules-fixture'], prewarm: false, env: base },
    t.signal,
  );
  await using holder = await startedEve(
    app.path,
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
  await using other = await startedEve(app.path, base, t.signal);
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
