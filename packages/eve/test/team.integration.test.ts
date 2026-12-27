import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { DockerTestbed } from '@zukhruf/testing/docker';
import type { Client, ClientSession } from 'eve/client';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool } from 'pg';

import { XmlRenderer, role, verbatim } from '@deepagents/context';
import {
  type ServedEve,
  buildEveApp,
  worldDatabase,
} from '@deepagents/eve-testing';
import { cmd, result } from '@deepagents/eve-testing/model';
import type { SessionMirror } from '@deepagents/eve/mirror';
import { SandboxNotFoundError } from '@deepagents/sandbox';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';
import { MailboxStore, type Role, Team } from '@deepagents/team';

import {
  facts,
  fixture,
  settled,
  worldEnv,
} from '../src/testing/eve-app.fixture.ts';
import {
  eveClient,
  mirrorPool,
  openMirror,
} from '../src/testing/mirror-host.fixture.ts';

const agentName = 'agent';

/** The mirror's pool, with the team's mailbox tables beside the mirror's. */
async function teamPool(connectionString: string) {
  const pool = await mirrorPool(connectionString);
  await new MailboxStore(
    new PostgresDatabase(new NodePostgresQueryable(pool), { schema: 'public' }),
  ).provision();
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

/** A team fixture app on two eve processes, each running the mirror's leader. */
async function teamApp(
  signal: AbortSignal,
  options: {
    readonly overlays: readonly string[];
    readonly env: NodeJS.ProcessEnv;
    readonly prewarm: boolean;
    readonly openPool: typeof mirrorPool;
  } = {
    overlays: ['team-fixture'],
    env: {},
    prewarm: false,
    openPool: teamPool,
  },
) {
  const database = await worldDatabase(signal);
  const env = worldEnv(database.connectionString, options.env);
  const pool = await options.openPool(database.connectionString);
  const app = await buildEveApp(
    fixture(...options.overlays, 'mirror-leader-fixture'),
    {
      env,
      skipSandboxPrewarm: !options.prewarm,
      signal,
    },
  );
  const first = await app.serve(env, signal);
  const second = await app.serve(env, signal);
  const client = eveClient(first.origin);
  const mirror = await openMirror(pool, client);
  const mailbox = new MailboxStore(
    new PostgresDatabase(new NodePostgresQueryable(pool), { schema: 'public' }),
  );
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
      await mirror[Symbol.asyncDispose]();
      await second[Symbol.asyncDispose]();
      await first[Symbol.asyncDispose]();
      await app[Symbol.asyncDispose]();
      await pool[Symbol.asyncDispose]();
      await database[Symbol.asyncDispose]();
    },
  };
}

/**
 * A team app on a schema without the mailbox tables, whose agents have the
 * team tools and no `teamInstructions`: a `send_message` is the first use of
 * the mailbox.
 */
async function appWithoutMailboxTables(
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
) {
  return teamApp(signal, {
    overlays: ['team-fixture', 'team-tools-only-fixture'],
    env,
    prewarm: false,
    openPool: mirrorPool,
  });
}

async function mailboxTables(pool: Pool): Promise<string[]> {
  const { rows } = await pool.query<{ name: string }>(
    `SELECT table_name AS name FROM information_schema.tables
      WHERE table_name LIKE 'zukhruf\\_mailbox\\_%' ORDER BY table_name`,
  );
  return rows.map(({ name }) => name);
}

/** Kills the eve process at once and resolves when its port refuses connections. */
async function killed(eve: ServedEve, signal: AbortSignal): Promise<void> {
  eve.signal('SIGKILL', { to: 'group' });
  await eve.ended;
  await waitFor(
    async () => assert.rejects(fetch(`${eve.origin}/eve/v1/health`), TypeError),
    { signal },
  );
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
  // The child's final answer joins the wait's turn after the tool's result,
  // so the model answers its `napped` (with `ok`) in that turn.
  assert.equal(await ask(cmd('wait_agent', { timeout_ms: 30_000 })), 'ok');
  assert.deepEqual(
    (await facts(origin, session.id))
      .filter((fact) => fact.type === 'call.settled')
      .at(-1)?.data.output,
    { message: 'Wait completed.', timed_out: false },
  );
  assert.equal(await ask('inbox'), 'empty');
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

test("mail that lands while an agent's turn runs reaches that turn's next model call, as Codex's pending input does: the child reads its parent's message mid-nap, the parent its child's final answer mid-wait, and neither is handed over again", async (t) => {
  await using team = await teamApp(t.signal);
  const { origin } = team.first;
  const { session, conversation } = await rootSession(
    team.client,
    team.mirror,
    'same-turn',
  );
  const ask = (text: string) => turn(origin, session, text, t.signal);

  assert.deepEqual(
    result(
      await ask(
        cmd('spawn_agent', {
          agent_type: 'worker',
          task_name: 'a',
          message: 'nap 5000',
          fork_turns: 'none',
        }),
      ),
    ),
    { task_name: '/root/a' },
  );
  const child = await waitFor(
    async () => {
      const members = await team.mirror.members(
        await team.mirror.thread(session.id),
      );
      const a = members.find((member) => member.path.toString() === '/root/a');
      assert.ok(a);
      return a.conversation;
    },
    { signal: t.signal },
  );
  // The child's one call is its nap: past it, the child's turn is running.
  await waitFor(
    async () =>
      assert.ok(
        (await facts(origin, child.chatId)).some(
          (fact) => fact.type === 'call.started',
        ),
      ),
    { signal: t.signal, interval: 10 },
  );

  // The child, still napping, answers the message's `echo echo got it` with
  // `echo got it`; the parent, still waiting, answers that final answer's
  // `echo got it` with `got it`.
  assert.equal(
    result(
      await ask(
        cmd('send_message', { target: 'a', message: 'echo echo got it' }),
      ),
    ),
    '',
  );
  assert.equal(await ask(cmd('wait_agent', { timeout_ms: 30_000 })), 'got it');
  assert.equal(await team.mailbox.hasPending(conversation), false);
  assert.equal(await team.mailbox.hasPending(child), false);
  assert.equal(await ask('inbox'), 'empty');
});

test("send_message makes the mailbox's missing tables and stores the mail", async (t) => {
  await using team = await appWithoutMailboxTables(t.signal, {});
  const { session, conversation } = await rootSession(
    team.client,
    team.mirror,
    'first-mail',
  );
  assert.deepEqual(await mailboxTables(team.pool), []);

  const sent = await turn(
    team.first.origin,
    session,
    cmd('send_message', { target: '/root', message: 'note' }),
    t.signal,
  );

  assert.equal(result(sent), '');
  assert.deepEqual(await mailboxTables(team.pool), [
    'zukhruf_mailbox_activity',
    'zukhruf_mailbox_consumed_terminal_ids',
    'zukhruf_mailbox_items',
  ]);
  assert.deepEqual(
    (await team.mailbox.drain(conversation)).map(({ content }) => content),
    ['note'],
  );
});

test('send_message over a mailbox that may not migrate fails on the missing tables and makes none', async (t) => {
  await using team = await appWithoutMailboxTables(t.signal, {
    TEST_MAILBOX_MIGRATE: 'false',
  });
  const { session } = await rootSession(
    team.client,
    team.mirror,
    'refused-mail',
  );

  const sent = await turn(
    team.first.origin,
    session,
    cmd('send_message', { target: '/root', message: 'note' }),
    t.signal,
  );

  assert.match(
    String(result(sent)),
    /The database does not store the declaration as declared:\n {2}public\.zukhruf_mailbox_items \(table\) is missing\./,
  );
  assert.deepEqual(await mailboxTables(team.pool), []);
});

test('a spawned child runs only once its lineage is in the mirror, however long the registration takes (race 1)', async (t) => {
  await using team = await teamApp(t.signal);
  const { origin } = team.first;
  const { session, conversation } = await rootSession(
    team.client,
    team.mirror,
    'race-1',
  );
  const witness = await rootSession(team.client, team.mirror, 'race-1-witness');

  // A child's registration takes its tree's root row: holding it stalls the
  // spawn between `create` and `send`, while another session runs a whole
  // turn of the child's shape, as a child that was sent first would have.
  const holder = await team.pool.connect();
  try {
    await holder.query('BEGIN');
    const held = await holder.query<{ pid: number }>(
      'SELECT pg_backend_pid() AS pid FROM eve_mirror_sessions WHERE chat_id = $1 FOR UPDATE',
      [conversation.chatId],
    );
    const root = held.rows.at(0);
    assert.ok(root);
    await session.send(
      cmd('spawn_agent', {
        agent_type: 'worker',
        task_name: 'early',
        message: cmd('list_agents', { path_prefix: '/root/early' }),
        fork_turns: 'none',
      }),
    );
    // The mirror's leader writes the root's lines to the same row, so the
    // registration can queue behind the leader and not behind the holder
    // itself: follow the chain, and count only the team fixture's pool.
    await waitFor(
      async () => {
        const { rows } = await team.pool.query<{ stalled: number }>(
          `WITH RECURSIVE blocked (pid) AS (
             SELECT $1::int
             UNION
             SELECT waiter.pid FROM pg_stat_activity waiter
               JOIN blocked ON blocked.pid = ANY (pg_blocking_pids(waiter.pid))
           )
           SELECT count(*)::int AS stalled
             FROM blocked JOIN pg_stat_activity USING (pid)
            WHERE application_name LIKE 'eve-team-%'
              AND query LIKE '%eve_mirror_sessions%'`,
          [root.pid],
        );
        assert.deepEqual(rows, [{ stalled: 1 }]);
      },
      { signal: t.signal },
    );
    await turn(origin, witness.session, cmd('list_agents', {}), t.signal);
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
  await killed(team.first, t.signal);
  await killed(team.second, t.signal);

  await using restarted = await team.app
    .command(team.first.port, team.env)
    .start({ ready: { line: /Listening on/ }, signal: t.signal });
  assert.match(restarted.readyLine, /Listening on/);
  await waitFor(
    async () => assert.equal(await team.mailbox.hasPending(conversation), true),
    { signal: t.signal },
  );
  assert.equal(
    await turn(team.first.origin, session, 'inbox', t.signal),
    'Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/late\nPayload:\nnapped',
  );
});

/**
 * The team-profile fixture on two eve processes: its profiles' sandboxes are
 * Docker environments in the namespaces `<namespace>-root` and
 * `<namespace>-worker`, labelled for the testbed's reaper.
 */
async function profileApp(signal: AbortSignal) {
  const { Labels } = await new DockerTestbed({
    environment: process.env,
  }).defaults();
  const namespace = `eve-team-${randomUUID()}`;
  const team = await teamApp(signal, {
    overlays: ['team-profile-fixture'],
    env: {
      TEST_SANDBOX_NAMESPACE: namespace,
      TEST_SANDBOX_LABELS: JSON.stringify(Labels),
    },
    prewarm: true,
    openPool: teamPool,
  });
  const environment = (profile: string) =>
    new DockerSandboxEnvironment({
      namespace: `${namespace}-${profile}`,
      container: { Labels },
    });
  return Object.assign(team, {
    root: environment('root'),
    worker: environment('worker'),
  });
}

/** The payload of the one FINAL_ANSWER envelope an `inbox` reply holds. */
function finalAnswer(inbox: string): string {
  assert.ok(inbox.startsWith('Message Type: FINAL_ANSWER'), inbox);
  const payload = inbox.split('Payload:\n').at(1);
  if (payload === undefined) assert.fail(inbox);
  return payload;
}

const teamToolNames = [
  'followup_task',
  'interrupt_agent',
  'list_agents',
  'send_message',
  'spawn_agent',
  'wait_agent',
];

/**
 * The system instructions the old engine rendered for a turn: the profile's
 * instructions, then the team's guidance for the agent's role and its
 * multi-agent mode message, the team being the fixture's.
 */
function systemInstructions(prompt: string, agentRole: Role): string {
  const team = Team.codex({
    maxConcurrentThreads: 3,
    multiAgentMode: 'proactive',
  });
  const guidance =
    team.guidance(agentRole) ??
    assert.fail('the team has no guidance for the role');
  return new XmlRenderer().render([
    role(prompt),
    role(guidance),
    verbatim(team.multiAgentModeMessage),
  ]);
}

test("a spawned child runs as its agent type's profile: the worker's model, instructions, team guidance and tools, not the root's, and spawns only the worker's own subagents", async (t) => {
  await using team = await profileApp(t.signal);
  const { origin } = team.first;
  const { session, conversation } = await rootSession(
    team.client,
    team.mirror,
    'profiles',
  );
  const ask = (text: string) => turn(origin, session, text, t.signal);

  assert.deepStrictEqual(JSON.parse(await ask('whoami')), {
    model: 'root-mock',
    instructions: [systemInstructions('ROOT-PROMPT', 'root')],
    tools: ['root_only', ...teamToolNames].sort(),
    spawn:
      'Spawn an independent subagent. Available agent types: worker: Does one task.',
  });

  const spawn = (name: string, message: string) =>
    ask(
      cmd('spawn_agent', {
        agent_type: 'worker',
        task_name: name,
        message,
        fork_turns: 'none',
      }),
    );
  // The child's answer may land before a wait's turn starts, which hands it
  // over as that turn's input and waits for later mail (#9049): the test reads
  // the mailbox itself.
  const settledChild = async () => {
    await waitFor(
      async () =>
        assert.equal(await team.mailbox.hasPending(conversation), true),
      { signal: t.signal },
    );
    return finalAnswer(await ask('inbox'));
  };

  assert.deepStrictEqual(result(await spawn('w', 'whoami')), {
    task_name: '/root/w',
  });
  assert.deepStrictEqual(JSON.parse(await settledChild()), {
    model: 'worker-mock',
    instructions: [systemInstructions('WORKER-PROMPT', 'subagent')],
    // eve offers its task tools beside bash, which can run as a task.
    tools: [
      'bash',
      'eve__task_cancel',
      'eve__task_wait',
      'worker_only',
      ...teamToolNames,
    ].sort(),
    spawn: 'Spawn an independent subagent. Available agent types: none.',
  });

  assert.deepStrictEqual(
    result(
      await spawn(
        'nested',
        cmd('spawn_agent', {
          agent_type: 'worker',
          task_name: 'deeper',
          message: 'whoami',
          fork_turns: 'none',
        }),
      ),
    ),
    { task_name: '/root/nested' },
  );
  assert.equal(
    result(await settledChild()),
    'Error: spawn_agent: agent type "worker" is not a subagent of "worker"',
  );
});

test("a spawned child's sandbox lives in its profile's environment: a file the worker writes is in the worker environment and not the root's", async (t) => {
  await using team = await profileApp(t.signal);
  const { session, conversation } = await rootSession(
    team.client,
    team.mirror,
    'sandbox',
  );
  let child: string | undefined;
  try {
    const ask = (text: string) =>
      turn(team.first.origin, session, text, t.signal);
    assert.deepStrictEqual(
      result(
        await ask(
          cmd('spawn_agent', {
            agent_type: 'worker',
            task_name: 'writer',
            message: cmd('bash', {
              command: 'echo from-worker > note.txt',
            }),
            fork_turns: 'none',
          }),
        ),
      ),
      { task_name: '/root/writer' },
    );
    child = await waitFor(
      async () => {
        const members = await team.mirror.members(
          await team.mirror.thread(session.id),
        );
        const writer = members.find(
          (member) => member.path.toString() === '/root/writer',
        );
        assert.ok(writer);
        return writer.conversation.chatId;
      },
      { signal: t.signal },
    );
    // The writer's final answer reaches the root's mailbox once its turn
    // settles; a wait could miss it as the profile test's would (#9049).
    await waitFor(
      async () =>
        assert.equal(await team.mailbox.hasPending(conversation), true),
      { signal: t.signal },
    );

    const chat = { chatId: child, userId: 'test' };
    {
      await using sandbox = await team.worker.resume(chat);
      const read = await sandbox.run({ command: 'cat note.txt' });
      assert.deepStrictEqual(
        [read.exitCode, read.stdout],
        [0, 'from-worker\n'],
      );
    }
    await assert.rejects(team.root.resume(chat), SandboxNotFoundError);
  } finally {
    for (const chatId of [
      session.id,
      ...(child === undefined ? [] : [child]),
    ]) {
      await team.root.delete({ chatId, userId: 'test' });
      await team.worker.delete({ chatId, userId: 'test' });
    }
  }
});
