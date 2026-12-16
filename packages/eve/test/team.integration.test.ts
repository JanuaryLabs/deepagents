import { NodePostgresQueryable } from '@zukhruf/sql/postgres';
import { waitFor } from '@zukhruf/testing/async';
import type { Client, ClientSession } from 'eve/client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { SessionMirror } from '@deepagents/eve/mirror';
import { PostgresMailboxStore } from '@deepagents/team';

import {
  builtApp,
  eveStart,
  facts,
  settled,
  startedEve,
  worldDatabase,
  worldEnv,
} from './eve-app.ts';
import { eveClient, mirrorPool, openMirror, running } from './mirror-host.ts';

const agentName = 'agent';

/** The mirror's pool, with the team's mailbox tables beside the mirror's. */
async function teamPool(connectionString: string) {
  const pool = await mirrorPool(connectionString);
  await PostgresMailboxStore.declaration().apply(
    new NodePostgresQueryable(pool),
    { rows: 'keep' },
  );
  return pool;
}

/** A registered root session on `client`, as the deepagents channel registers one before its first send. */
async function rootSession(
  client: Client,
  mirror: SessionMirror,
  chatId: string,
) {
  const { session } = await client.sessions.create();
  const conversation = { chatId, userId: 'alice' };
  await mirror.register({ sessionId: session.id, conversation, agentName });
  return { session, conversation };
}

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

/** The team's fixture app on two eve processes, with the mirror's leader in the test process. */
async function teamApp(signal: AbortSignal) {
  const database = await worldDatabase(signal);
  const env = worldEnv(database.connectionString, {});
  const pool = await teamPool(database.connectionString);
  const app = await builtApp(
    { overlays: ['team-fixture'], prewarm: false, env },
    signal,
  );
  const first = await startedEve(app.path, env, signal);
  const second = await startedEve(app.path, env, signal);
  const client = eveClient(first.origin);
  const mirror = await openMirror(pool, client);
  const mailbox = await PostgresMailboxStore.open({ pool });
  const leader = running(mirror);
  return {
    database,
    env,
    pool,
    app,
    first,
    second,
    client,
    mirror,
    mailbox,
    async [Symbol.asyncDispose]() {
      await leader[Symbol.asyncDispose]();
      await mirror[Symbol.asyncDispose]();
      await second[Symbol.asyncDispose]();
      await first[Symbol.asyncDispose]();
      await app[Symbol.asyncDispose]();
      await pool[Symbol.asyncDispose]();
      await database[Symbol.asyncDispose]();
    },
  };
}

test('the Codex verbs run through the team tools on two eve processes: spawn, wait, send, follow up, list, interrupt and the cap', async (t) => {
  await using team = await teamApp(t.signal);
  const { origin } = team.first;
  const { session, conversation } = await rootSession(
    team.client,
    team.mirror,
    'verbs',
  );
  const ask = (text: string) => turn(origin, session, text, t.signal);

  assert.deepEqual(
    result(
      await ask(
        cmd('spawn_agent', {
          agent_type: 'worker',
          task_name: 'a',
          message: 'nap 4000',
          fork_turns: 'none',
        }),
      ),
    ),
    { task_name: '/root/a' },
  );
  assert.deepEqual(
    result(await ask(cmd('wait_agent', { timeout_ms: 30_000 }))),
    {
      message: 'Wait completed.',
      timed_out: false,
    },
  );
  assert.equal(
    await ask('inbox'),
    'Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/a\nPayload:\nnapped',
  );
  assert.deepEqual(result(await ask(cmd('wait_agent', { timeout_ms: 100 }))), {
    message: 'Wait timed out.',
    timed_out: true,
  });
  assert.deepEqual(result(await ask(cmd('list_agents', {}))), {
    agents: [
      { agent_name: '/root', agent_status: 'running' },
      { agent_name: '/root/a', agent_status: { completed: 'napped' } },
    ],
  });

  assert.equal(
    result(
      await ask(cmd('send_message', { target: 'a', message: 'note for a' })),
    ),
    '',
  );
  assert.equal(
    result(await ask(cmd('followup_task', { target: 'a', message: 'inbox' }))),
    '',
  );
  // The follow-up's answer may land before a wait's turn starts, which
  // hands it over as that turn's input: the test reads the mailbox itself.
  await waitFor(
    async () => assert.equal(await team.mailbox.hasPending(conversation), true),
    { signal: t.signal },
  );
  assert.equal(
    await ask('inbox'),
    'Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/a\nPayload:\nMessage Type: MESSAGE\nTask name: /root/a\nSender: /root\nPayload:\nnote for a',
  );

  const napping = (name: string) =>
    ask(
      cmd('spawn_agent', {
        agent_type: 'worker',
        task_name: name,
        message: 'nap 120000',
        fork_turns: 'none',
      }),
    );
  assert.deepEqual(result(await napping('b')), { task_name: '/root/b' });
  assert.deepEqual(result(await napping('c')), { task_name: '/root/c' });
  await waitFor(
    async () =>
      assert.deepEqual(
        result(await ask(cmd('list_agents', { path_prefix: 'b' }))),
        {
          agents: [{ agent_name: '/root/b', agent_status: 'running' }],
        },
      ),
    { signal: t.signal },
  );
  const full = await ask(
    cmd('spawn_agent', {
      agent_type: 'worker',
      task_name: 'd',
      message: 'echo from d',
      fork_turns: 'none',
    }),
  );
  assert.match(full, /collab spawn failed: agent thread limit reached/);

  assert.deepEqual(result(await ask(cmd('interrupt_agent', { target: 'b' }))), {
    previous_status: 'running',
  });
  await waitFor(
    async () =>
      assert.deepEqual(
        result(await ask(cmd('list_agents', { path_prefix: 'b' }))),
        {
          agents: [{ agent_name: '/root/b', agent_status: 'interrupted' }],
        },
      ),
    { signal: t.signal },
  );
  assert.deepEqual(
    result(await ask(cmd('interrupt_agent', { target: 'nobody' }))),
    { previous_status: 'not_found' },
  );
});

test('a spawned child runs only once its lineage is in the mirror, however long the registration takes (race 1)', async (t) => {
  await using team = await teamApp(t.signal);
  const { origin } = team.first;
  const { session, conversation } = await rootSession(
    team.client,
    team.mirror,
    'race-1',
  );

  // A child's registration takes its tree's root row: holding it stalls the
  // spawn between `create` and `send`, long enough for a child that was sent
  // first to run its whole first turn.
  const holder = await team.pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query(
      'SELECT 1 FROM eve_mirror_sessions WHERE chat_id = $1 FOR UPDATE',
      [conversation.chatId],
    );
    await session.send(
      cmd('spawn_agent', {
        agent_type: 'worker',
        task_name: 'early',
        message: cmd('list_agents', { path_prefix: '/root/early' }),
        fork_turns: 'none',
      }),
    );
    await delay(8_000, undefined, { signal: t.signal });
    await holder.query('COMMIT');
  } finally {
    holder.release();
  }

  await waitFor(
    async () => assert.equal(await team.mailbox.hasPending(conversation), true),
    { signal: t.signal },
  );
  assert.equal(
    await turn(origin, session, 'inbox', t.signal),
    `Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/early\nPayload:\nRESULT ${JSON.stringify(
      {
        type: 'json',
        value: {
          agents: [{ agent_name: '/root/early', agent_status: 'running' }],
        },
      },
    )}`,
  );
});

test("a child's final answer reaches its parent when every eve process is killed right after the child's turn settles (race 3)", async (t) => {
  await using team = await teamApp(t.signal);
  const { session, conversation } = await rootSession(
    team.client,
    team.mirror,
    'race-3',
  );
  await session.send(
    cmd('spawn_agent', {
      agent_type: 'worker',
      task_name: 'late',
      message: 'nap 3000',
      fork_turns: 'none',
    }),
  );
  const child = await waitFor(
    async () => {
      const members = await team.mirror.members(
        await team.mirror.thread(session.id),
      );
      const late = members.find(
        (member) => member.path.toString() === '/root/late',
      );
      assert.ok(late);
      return late.conversation.chatId;
    },
    { signal: t.signal },
  );
  await waitFor(
    async () =>
      assert.equal(settled(await facts(team.first.origin, child)).length, 1),
    { signal: t.signal, interval: 10 },
  );
  for (const eve of [team.first, team.second]) {
    eve.signal('SIGKILL', { to: 'group' });
    await eve.ended;
    await waitFor(
      async () => await assert.rejects(fetch(`${eve.origin}/eve/v1/health`)),
      { signal: t.signal },
    );
  }

  // The mirror's client reads from the first process's port.
  await using restarted = await eveStart(
    team.app.path,
    team.first.port,
    team.env,
  ).start({ ready: { line: /Listening on/ }, signal: t.signal });
  assert.ok(restarted);
  await waitFor(
    async () => assert.equal(await team.mailbox.hasPending(conversation), true),
    { signal: t.signal },
  );
  assert.equal(
    await turn(team.first.origin, session, 'inbox', t.signal),
    'Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/late\nPayload:\nnapped',
  );
});
