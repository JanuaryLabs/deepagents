import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { TestClock } from '@zukhruf/testing/clock';
import { type UIMessage, isTextUIPart } from 'ai';
import { Client, type ClientSession } from 'eve/client';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getTestContext, test } from 'node:test';
import pg from 'pg';

import { ContextStore, isRecord } from '@deepagents/context';
import { buildEveApp, worldDatabase } from '@deepagents/eve-testing';
import {
  type Outgoing,
  RetentionNotDefaultError,
  SessionMirror,
  agentTurnId,
} from '@deepagents/eve/mirror';
import {
  AgentThread,
  ConversationArchivedError,
  ConversationNotArchivedError,
  ConversationNotFoundError,
  type ConversationStatusEvent,
  DeletedConversationStore,
  EmptySessionTitleError,
  TurnNotFoundError,
} from '@deepagents/sessions';

import {
  credentials,
  fixture,
  worldEnv,
} from '../src/testing/eve-app.fixture.ts';
import {
  eveClient,
  mirrorPool,
  openMirror,
} from '../src/testing/mirror-host.fixture.ts';

// The mirror's clock is `globalThis`, and the tests of this file run at the
// same time (ADR 0026 of @zukhruf/nx), so t.mock.timers would stop the timers
// of every test. The globals are replaced once here: every 500 ms timer started
// in a leader that `leaders.run` started (its polls, and the second retry wait
// of eve's client, which is also 500 ms) and that leader's time are its test's
// clock; everything else is real, the timers of the leader's sockets too: undici calls methods
// of a Node.js timer that a TestClock's timer lacks, and its timer serves the
// requests of every test. A clear in the leader goes to both clocks, and each
// ignores a timer of the other. The same idea as in
// packages/agent/src/plugins/http/http.integration.test.ts, which scopes by
// test; here the test itself waits on real time.
const POLL_MS = 500;
const leaders = new AsyncLocalStorage<{
  readonly clock: TestClock;
  /** How many polls the leader has started. */
  polls: number;
}>();
const real = {
  setTimeout,
  clearTimeout,
  now: performance.now.bind(performance),
};
Object.assign(globalThis, {
  setTimeout(
    callback: (...args: unknown[]) => void,
    ms = 0,
    ...args: unknown[]
  ) {
    const leader = leaders.getStore();
    if (leader === undefined || ms !== POLL_MS) {
      return real.setTimeout(callback, ms, ...args);
    }
    leader.polls += 1;
    return leader.clock.setTimeout(() => callback(...args), ms);
  },
  clearTimeout(timer?: NodeJS.Timeout) {
    leaders.getStore()?.clock.clearTimeout(timer);
    real.clearTimeout(timer);
  },
});
Object.assign(performance, {
  now: () => leaders.getStore()?.clock.performance.now() ?? real.now(),
});

const conversation = { chatId: 'parity-chat', userId: 'parity-user' };
/** The root agent's name, which the channel gives `register` from eve's `describe()`. */
const agentName = 'agent';
const active = { type: 'active', activeFlags: [] } as const;
const idle = { type: 'idle' } as const;

/**
 * Ledger (#8799, strike 2 of one piece of knowledge): this literal and the one
 * in packages/agent/src/runtime/conversation-status/status-parity.integration.test.ts
 * are the same status sequence for the same scripted turns (a plain turn, a
 * tool call, an approval that pauses then resumes, a user-input pause, a
 * cancel), one per engine, because ADR 0001 forbids either engine importing
 * the other. Mirror every change in both copies and name both files in the
 * commit. Both engines stay, so the copies end only by extraction at a third
 * consumer.
 */
const statusParity: ConversationStatusEvent[] = [
  { type: 'change', conversation, status: active },
  { type: 'change', conversation, status: idle },
  { type: 'change', conversation, status: active },
  { type: 'change', conversation, status: idle },
  { type: 'change', conversation, status: active },
  {
    type: 'change',
    conversation,
    status: { type: 'active', activeFlags: ['waitingOnApproval'] },
  },
  { type: 'change', conversation, status: active },
  { type: 'change', conversation, status: idle },
  { type: 'change', conversation, status: active },
  {
    type: 'change',
    conversation,
    status: { type: 'active', activeFlags: ['waitingOnUserInput'] },
  },
  { type: 'change', conversation, status: active },
  { type: 'change', conversation, status: idle },
  { type: 'change', conversation, status: active },
  { type: 'change', conversation, status: idle },
];

/** The mirror's feed from now on, read until disposal. */
function recordedFeed(mirror: SessionMirror) {
  const stop = new AbortController();
  const events: ConversationStatusEvent[] = [];
  const reading = (async () => {
    for await (const event of await mirror.subscribe(stop.signal)) {
      events.push(event);
    }
  })();
  return {
    events,
    async [Symbol.asyncDispose]() {
      stop.abort();
      await reading.catch((error: unknown) => {
        if (!stop.signal.aborted) throw error;
      });
    },
  };
}

/** The data of the session's latest event of `type`, from a fresh full read. */
async function latest(
  session: ClientSession,
  type: string,
): Promise<Record<string, unknown>> {
  const events = await Array.fromAsync(
    session.stream({ startIndex: 0, follow: false }),
  );
  const found = events.findLast((event) => event.type === type);
  assert.ok(found, `the session has a ${type}`);
  const data: unknown = found.data;
  assert.ok(isRecord(data));
  return { ...data };
}

/** A person's message `id` as the channel admits it before its send. */
function outgoing(id: string): Outgoing {
  return {
    key: id,
    content: {
      kind: 'message',
      message: { id, role: 'user', parts: [{ type: 'text', text: id }] },
      digest: 'a digest',
    },
    from: 0,
  };
}

function messageText(message: UIMessage): string {
  return message.parts
    .filter(isTextUIPart)
    .map((part) => part.text)
    .join('');
}

test('the mirror loses and repeats no event when the eve process that leads it is killed mid-turn and a restart takes over, its leader starting before the server listens', async (t) => {
  await using database = await worldDatabase(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using pool = await mirrorPool(database.connectionString);
  await using app = await buildEveApp(
    fixture('mirror-fixture', 'mirror-leader-fixture'),
    { env, skipSandboxPrewarm: true, signal: t.signal },
  );
  await using first = await app.serve(env, t.signal);
  const client = eveClient(first.origin);
  await using mirror = await openMirror(pool, client);
  await using feed = recordedFeed(mirror);
  const { events } = feed;
  const chat = { chatId: 'chat-1', userId: 'alice' };
  const { session } = await client.sessions.create();
  await mirror.register({
    sessionId: session.id,
    conversation: chat,
    agentName,
  });

  await session.send('slow one');
  await waitFor(async () => assert.equal(events.length, 1), {
    signal: t.signal,
  });
  first.signal('SIGKILL', { to: 'group' });
  await first.ended;

  await using _restarted = await app
    .command(first.port, env)
    .start({ ready: { line: /Listening on/ }, signal: t.signal });
  await waitFor(async () => assert.equal(events.length, 2), {
    signal: t.signal,
  });
  await session.send('slow two');
  await waitFor(async () => assert.equal(events.length, 4), {
    signal: t.signal,
  });

  const slow = Array.from({ length: 40 }, (_, index) => `word ${index} `);
  const read = await mirror.read(chat);
  assert.deepEqual(
    read.messages.map((message) => [message.role, messageText(message)]),
    [
      ['user', 'slow one'],
      ['assistant', slow.join('')],
      ['user', 'slow two'],
      ['assistant', slow.join('')],
    ],
  );
  assert.deepEqual(
    read.turns.map((turn) => turn.status),
    ['completed', 'completed'],
  );
  assert.deepEqual(read.status, idle);
  assert.deepEqual(
    events,
    [active, idle, active, idle].map((status) => ({
      type: 'change',
      conversation: chat,
      status,
    })),
  );
});

test('the mirror feeds the status sequence the old engine gives for the same scripted turns, and reads them back as a session', async (t) => {
  await using database = await worldDatabase(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using pool = await mirrorPool(database.connectionString);
  await using app = await buildEveApp(
    fixture('parity-fixture', 'mirror-leader-fixture'),
    { env, skipSandboxPrewarm: true, signal: t.signal },
  );
  await using eve = await app.serve(env, t.signal);
  const client = eveClient(eve.origin);
  await using mirror = await openMirror(pool, client);
  await using feed = recordedFeed(mirror);
  const { events } = feed;
  const { session } = await client.sessions.create();
  await mirror.register({ sessionId: session.id, conversation, agentName });
  const fed = (length: number) =>
    waitFor(async () => assert.equal(events.length, length), {
      signal: t.signal,
    });

  await session.send('plain');
  await fed(2);
  await session.send('tool');
  await fed(4);
  await session.send('approve');
  await fed(6);
  const approval = await latest(session, 'interaction.opened');
  assert.equal(typeof approval.interactionId, 'string');
  await session.respond([
    { interactionId: String(approval.interactionId), optionId: 'approve' },
  ]);
  await fed(8);
  await session.send('ask');
  await fed(10);
  const question = await latest(session, 'interaction.opened');
  await session.respond([
    { interactionId: String(question.interactionId), text: 'the first' },
  ]);
  await fed(12);
  await session.send('slow');
  await fed(13);
  await session.cancel();
  await fed(14);

  assert.deepEqual(events, statusParity);
  const read = await mirror.read(conversation);
  assert.deepEqual(
    read.turns.map((turn) => turn.status),
    ['completed', 'completed', 'completed', 'completed', 'interrupted'],
  );
  assert.deepEqual(
    read.messages
      .filter((message) => message.role === 'user')
      .map((message) => messageText(message)),
    ['plain', 'tool', 'approve', 'ask', 'slow'],
  );
  assert.deepEqual(
    read.messages.flatMap((message) =>
      message.parts.flatMap((part) =>
        'toolCallId' in part ? [[part.type, part.state]] : [],
      ),
    ),
    [
      ['tool-lookup', 'output-available'],
      ['tool-send', 'output-available'],
      ['tool-ask_question', 'output-available'],
    ],
  );
  assert.deepEqual(read.status, idle);
  const chat = await new ContextStore(
    new PostgresDatabase(new NodePostgresQueryable(pool), { schema: 'public' }),
  ).getChat(conversation.chatId);
  assert.equal(
    AgentThread.fromMetadata(conversation, chat?.metadata)?.preview,
    'plain',
  );
});

test('a subagent session reports its progress as a child of the root that opened it', async (t) => {
  await using database = await worldDatabase(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using pool = await mirrorPool(database.connectionString);
  await using app = await buildEveApp(
    fixture('parity-fixture', 'mirror-leader-fixture'),
    { env, skipSandboxPrewarm: true, signal: t.signal },
  );
  await using eve = await app.serve(env, t.signal);
  const client = eveClient(eve.origin);
  await using mirror = await openMirror(pool, client);
  await using feed = recordedFeed(mirror);
  const { events } = feed;
  const root = { chatId: 'tree-chat', userId: 'carol' };
  const { session } = await client.sessions.create();
  await mirror.register({
    sessionId: session.id,
    conversation: root,
    agentName,
  });

  await session.send('delegate');
  await waitFor(async () => assert.equal(events.length, 4), {
    signal: t.signal,
  });

  const opened = await latest(session, 'child.opened');
  const childId = String(opened.sessionId);
  const child = { chatId: childId, userId: root.userId };
  const progress = {
    chatId: childId,
    treeId: root.chatId,
    path: `/root/${childId}`,
    parentChatId: root.chatId,
    declarationName: 'helper',
    activities: {},
  };
  assert.deepEqual(
    events.filter(
      (event) =>
        event.type === 'change' && event.conversation.chatId !== root.chatId,
    ),
    [
      {
        type: 'change',
        conversation: child,
        status: active,
        child: { ...progress, state: 'running' },
      },
      {
        type: 'change',
        conversation: child,
        status: idle,
        child: { ...progress, state: 'completed' },
      },
    ],
  );
  assert.deepEqual(
    events.filter(
      (event) =>
        event.type === 'change' && event.conversation.chatId === root.chatId,
    ),
    [
      { type: 'change', conversation: root, status: active },
      { type: 'change', conversation: root, status: idle },
    ],
  );
  const read = await mirror.read(child);
  assert.deepEqual(
    read.messages
      .filter((message) => message.role === 'assistant')
      .map((message) => messageText(message)),
    ['helped'],
  );
});

test('the mirror refuses a session whose agent keeps its run data for no time', async (t) => {
  await using database = await worldDatabase(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using app = await buildEveApp(fixture('retention-fixture'), {
    env,
    skipSandboxPrewarm: true,
    signal: t.signal,
  });
  await using eve = await app.serve(env, t.signal);
  await using pool = await mirrorPool(database.connectionString);
  const client = eveClient(eve.origin);
  await using mirror = await openMirror(pool, client);

  const { session } = await client.sessions.create();

  await assert.rejects(
    mirror.register({
      sessionId: session.id,
      conversation: { chatId: 'chat-2', userId: 'bob' },
      agentName,
    }),
    (error: unknown) =>
      error instanceof RetentionNotDefaultError &&
      error.sessionId === session.id &&
      error.retention === '0',
  );
});

test('the mirror stops when a subagent keeps its run data for no time', async (t) => {
  await using database = await worldDatabase(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using app = await buildEveApp(
    fixture('parity-fixture', 'child-retention-fixture'),
    { env, skipSandboxPrewarm: true, signal: t.signal },
  );
  await using eve = await app.serve(env, t.signal);
  await using pool = await mirrorPool(database.connectionString);
  const client = eveClient(eve.origin);
  await using mirror = await openMirror(pool, client);
  const { session } = await client.sessions.create();
  await mirror.register({
    sessionId: session.id,
    conversation: { chatId: 'chat-3', userId: 'dan' },
    agentName,
  });
  const run = mirror.run(t.signal);

  await session.send('delegate');

  const refusal = await run.then(
    () => assert.fail('the mirror ran on'),
    (error: unknown) => error,
  );
  const opened = await latest(session, 'child.opened');
  assert.ok(refusal instanceof RetentionNotDefaultError, String(refusal));
  assert.deepEqual(
    { sessionId: refusal.sessionId, retention: refusal.retention },
    { sessionId: String(opened.sessionId), retention: '0' },
  );
});

test('an eve process whose mirror leader stops on a subagent that keeps its run data for no time ends with exit code 1 and the refusal on stderr', async (t) => {
  await using database = await worldDatabase(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using pool = await mirrorPool(database.connectionString);
  await using app = await buildEveApp(
    fixture(
      'parity-fixture',
      'child-retention-fixture',
      'mirror-leader-fixture',
    ),
    { env, skipSandboxPrewarm: true, signal: t.signal },
  );
  await using eve = await app.serve(env, t.signal);
  const client = eveClient(eve.origin);
  await using mirror = await openMirror(pool, client);
  const { session } = await client.sessions.create();
  await mirror.register({
    sessionId: session.id,
    conversation: { chatId: 'chat-4', userId: 'erin' },
    agentName,
  });

  await session.send('delegate');

  const end = await eve.ended;
  assert.equal(end.exitCode, 1);
  assert.match(
    eve.stderrTail(),
    /RetentionNotDefaultError: Session \S+ runs with retention "0"/,
  );
});

test('the mirror neither registers nor reads a deleted chat', async (t) => {
  await using database = await worldDatabase(t.signal);
  await using pool = await mirrorPool(database.connectionString);
  await using mirror = await openMirror(
    pool,
    new Client({ baseUrl: 'http://127.0.0.1:9' }),
  );
  const tombstones = new DeletedConversationStore(
    new PostgresDatabase(new NodePostgresQueryable(pool), { schema: 'public' }),
  );
  const deleted = { chatId: 'gone-chat', userId: 'erin' };
  await tombstones.add(deleted.chatId, Date.UTC(2026, 0, 1));

  await assert.rejects(
    mirror.register({
      sessionId: 'wrun_gone',
      conversation: deleted,
      agentName,
    }),
    ConversationNotFoundError,
  );
  await assert.rejects(mirror.read(deleted), ConversationNotFoundError);
});

test('the mirror names a session, its agent, its latest turn and each turn by our id, and supersede alone hides nothing while eve compacts nothing', async (t) => {
  await using database = await worldDatabase(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using pool = await mirrorPool(database.connectionString);
  await using app = await buildEveApp(
    fixture('parity-fixture', 'mirror-leader-fixture'),
    { env, skipSandboxPrewarm: true, signal: t.signal },
  );
  await using eve = await app.serve(env, t.signal);
  const client = eveClient(eve.origin);
  await using mirror = await openMirror(pool, client);
  await using feed = recordedFeed(mirror);
  const { events } = feed;
  const chat = { chatId: 'regen-chat', userId: 'frank' };
  const stranger = { chatId: chat.chatId, userId: 'mallory' };
  const { session } = await client.sessions.create();
  await mirror.register({
    sessionId: session.id,
    conversation: chat,
    agentName,
  });
  const fed = (length: number) =>
    waitFor(async () => assert.equal(events.length, length), {
      signal: t.signal,
    });

  assert.deepEqual(await mirror.session(chat), {
    sessionId: session.id,
    agentName,
  });
  await session.send('first');
  await fed(2);
  await session.send('second');
  await fed(4);

  const started = (
    await Array.fromAsync(session.stream({ startIndex: 0, follow: false }))
  ).findLast((event) => event.type === 'turn.started');
  assert.strictEqual(started?.type, 'turn.started');
  const latest = {
    turnId: started.data.turnId,
    agentTurnId: agentTurnId(chat, session.id, started.data.turnId),
    line: started.meta.position.line,
    status: 'completed',
  };
  assert.deepEqual(await mirror.session(chat), {
    sessionId: session.id,
    agentName,
    latest,
  });
  assert.equal(
    (await mirror.read(chat)).turns.at(-1)?.turnId,
    latest.agentTurnId,
  );
  assert.deepEqual(await mirror.turn(chat, latest.agentTurnId), latest);
  await assert.rejects(
    mirror.turn(chat, 'zukhruf-turn:unknown'),
    TurnNotFoundError,
  );
  await assert.rejects(mirror.supersede(chat, 'turn_99'), TurnNotFoundError);
  await assert.rejects(mirror.session(stranger), ConversationNotFoundError);
  await assert.rejects(
    mirror.turn(stranger, latest.agentTurnId),
    ConversationNotFoundError,
  );
  await assert.rejects(
    mirror.supersede(stranger, latest.turnId),
    ConversationNotFoundError,
  );

  // The exchange leaves the read when eve's compaction drops it (the
  // regenerate tests); this agent has no regenerate strategy, so it stays.
  await mirror.supersede(chat, latest.turnId);
  await session.send('second again');
  await fed(6);

  const read = await mirror.read(chat);
  assert.deepEqual(
    read.messages.map((message) => [message.role, messageText(message)]),
    [
      ['user', 'first'],
      ['assistant', 'word 0 '],
      ['user', 'second'],
      ['assistant', 'word 0 '],
      ['user', 'second again'],
      ['assistant', 'word 0 '],
    ],
  );
  assert.deepEqual(
    read.turns.map((turn) => turn.status),
    ['completed', 'completed', 'completed'],
  );
});

test('the mirror lists, renames, archives and unarchives a root session with its subagents, announcing each on the feed', async (t) => {
  await using database = await worldDatabase(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using pool = await mirrorPool(database.connectionString);
  await using app = await buildEveApp(
    fixture('parity-fixture', 'mirror-leader-fixture'),
    { env, skipSandboxPrewarm: true, signal: t.signal },
  );
  await using eve = await app.serve(env, t.signal);
  const client = eveClient(eve.origin);
  await using mirror = await openMirror(pool, client);
  await using feed = recordedFeed(mirror);
  const { events } = feed;
  const root = { chatId: 'listed-chat', userId: 'grace' };
  const stranger = { chatId: root.chatId, userId: 'mallory' };
  const { session } = await client.sessions.create();
  await mirror.register({
    sessionId: session.id,
    conversation: root,
    agentName,
  });
  await session.send('delegate');
  await waitFor(async () => assert.equal(events.length, 4), {
    signal: t.signal,
  });
  const child = {
    chatId: String((await latest(session, 'child.opened')).sessionId),
    userId: root.userId,
  };
  const fed = (length: number) =>
    waitFor(async () => assert.equal(events.length, length), {
      signal: t.signal,
    });
  const summary = (item: Awaited<ReturnType<SessionMirror['unarchive']>>) => ({
    chatId: item.chatId,
    userId: item.userId,
    title: item.title,
    preview: item.preview,
    archived: item.archivedAt !== undefined,
    status: item.status,
    children: item.children?.map(({ chatId, state }) => ({ chatId, state })),
  });
  const listed = {
    chatId: root.chatId,
    userId: root.userId,
    title: undefined,
    preview: 'delegate',
    archived: false,
    status: idle,
    children: [{ chatId: child.chatId, state: 'completed' }],
  };

  assert.deepEqual(
    (await mirror.history(root.userId, { archived: false, agentName })).map(
      summary,
    ),
    [listed],
  );
  assert.deepEqual(
    await mirror.history(root.userId, { archived: true, agentName }),
    [],
  );
  assert.deepEqual(
    await mirror.history(stranger.userId, { archived: false, agentName }),
    [],
  );

  await mirror.rename(root, '  Trip plan  ');
  await fed(5);
  await assert.rejects(mirror.rename(root, '   '), EmptySessionTitleError);
  await mirror.archive(root);
  await fed(7);
  await assert.rejects(mirror.archive(root), ConversationArchivedError);
  const archived = await mirror.history(root.userId, {
    archived: true,
    agentName,
  });
  assert.deepEqual(archived.map(summary), [
    { ...listed, title: 'Trip plan', archived: true },
  ]);
  assert.deepEqual(
    await mirror.history(root.userId, { archived: false, agentName }),
    [],
  );
  assert.equal((await mirror.read(root)).archivedAt, archived[0].archivedAt);
  assert.equal((await mirror.read(child)).archivedAt, archived[0].archivedAt);

  const unarchived = await mirror.unarchive(root);
  await fed(9);
  await assert.rejects(mirror.unarchive(root), ConversationNotArchivedError);
  assert.deepEqual(summary(unarchived), { ...listed, title: 'Trip plan' });
  assert.equal((await mirror.read(child)).archivedAt, undefined);
  assert.deepEqual(events.slice(4), [
    { type: 'titled', conversation: root, title: 'Trip plan' },
    { type: 'archived', conversation: root },
    { type: 'archived', conversation: child },
    { type: 'unarchived', conversation: root },
    { type: 'unarchived', conversation: child },
  ]);

  await assert.rejects(
    mirror.rename(stranger, 'Mine'),
    ConversationNotFoundError,
  );
  await assert.rejects(mirror.archive(stranger), ConversationNotFoundError);
  await assert.rejects(mirror.unarchive(stranger), ConversationNotFoundError);
  await assert.rejects(
    mirror.rename(child, 'A subagent'),
    ConversationNotFoundError,
  );
  await assert.rejects(mirror.archive(child), ConversationNotFoundError);
});

test('the mirror deletes a root session with its subagents: their chats go, their ids are refused, and the feed announces each', async (t) => {
  await using database = await worldDatabase(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using pool = await mirrorPool(database.connectionString);
  const storeDatabase = new PostgresDatabase(new NodePostgresQueryable(pool), {
    schema: 'public',
  });
  await using app = await buildEveApp(
    fixture('parity-fixture', 'mirror-leader-fixture'),
    { env, skipSandboxPrewarm: true, signal: t.signal },
  );
  await using eve = await app.serve(env, t.signal);
  const client = eveClient(eve.origin);
  await using mirror = await openMirror(pool, client);
  await using feed = recordedFeed(mirror);
  const { events } = feed;
  const root = { chatId: 'doomed-chat', userId: 'heidi' };
  const { session } = await client.sessions.create();
  await mirror.register({
    sessionId: session.id,
    conversation: root,
    agentName,
  });
  await session.send('delegate');
  await waitFor(async () => assert.equal(events.length, 4), {
    signal: t.signal,
  });
  const child = {
    chatId: String((await latest(session, 'child.opened')).sessionId),
    userId: root.userId,
  };
  const { latest: turn } = await mirror.session(root);
  assert.ok(turn);
  await mirror.admit(root, outgoing('acknowledged'));
  await mirror.sent(root, 'acknowledged', 'delivery');
  await mirror.admit(root, outgoing('open'));

  await assert.rejects(
    mirror.delete({ chatId: root.chatId, userId: 'mallory' }),
    ConversationNotFoundError,
  );
  await assert.rejects(mirror.delete(child), ConversationNotFoundError);
  await mirror.delete(root);
  await waitFor(async () => assert.equal(events.length, 6), {
    signal: t.signal,
  });

  assert.deepEqual(events.slice(4), [
    { type: 'deleted', conversation: child },
    { type: 'deleted', conversation: root },
  ]);
  const store = new ContextStore(storeDatabase);
  const tombstones = new DeletedConversationStore(storeDatabase);
  assert.equal(await store.getChat(root.chatId), undefined);
  assert.equal(await tombstones.has(root.chatId), true);
  assert.equal(await store.getChat(child.chatId), undefined);
  assert.equal(await tombstones.has(child.chatId), true);
  const { rows: kept } = await pool.query(
    `SELECT message_id AS id FROM eve_mirror_messages WHERE session_id = $1
     UNION ALL
     SELECT idempotency_key FROM eve_mirror_outbox WHERE session_id = $1`,
    [session.id],
  );
  assert.deepEqual(kept, []);
  assert.deepEqual(
    await mirror.history(root.userId, { archived: false, agentName }),
    [],
  );
  await assert.rejects(mirror.read(root), ConversationNotFoundError);
  await assert.rejects(mirror.read(child), ConversationNotFoundError);
  await assert.rejects(mirror.session(root), ConversationNotFoundError);
  await assert.rejects(
    mirror.turn(root, turn.agentTurnId),
    ConversationNotFoundError,
  );
  await assert.rejects(mirror.rename(root, 'Gone'), ConversationNotFoundError);
  await assert.rejects(mirror.archive(root), ConversationNotFoundError);
  await assert.rejects(mirror.unarchive(root), ConversationNotFoundError);
  await assert.rejects(
    mirror.supersede(root, turn.turnId),
    ConversationNotFoundError,
  );
  await assert.rejects(mirror.delete(root), ConversationNotFoundError);
  await assert.rejects(
    mirror.register({ sessionId: session.id, conversation: root, agentName }),
    ConversationNotFoundError,
  );
});

test('a send admitted and acknowledged a second time under its id keeps the first record and leaves nothing open', async (t) => {
  await using database = await worldDatabase(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using app = await buildEveApp(fixture('parity-fixture'), {
    env,
    skipSandboxPrewarm: true,
    signal: t.signal,
  });
  await using eve = await app.serve(env, t.signal);
  await using pool = await mirrorPool(database.connectionString);
  const client = eveClient(eve.origin);
  await using mirror = await openMirror(pool, client);
  const chat = { chatId: 'twice-sent-chat', userId: 'judy' };
  const { session } = await client.sessions.create();
  await mirror.register({
    sessionId: session.id,
    conversation: chat,
    agentName,
  });
  await mirror.admit(chat, outgoing('message'));
  await mirror.sent(chat, 'message', 'first delivery');

  await mirror.admit(chat, outgoing('message'));
  const [again] = await Promise.allSettled([
    mirror.sent(chat, 'message', 'second delivery'),
  ]);

  assert.deepStrictEqual(
    {
      again,
      message: await mirror.message(chat, 'message'),
      open: await mirror.outgoing(chat),
    },
    {
      again: { status: 'fulfilled', value: undefined },
      message: { digest: 'a digest', deliveryId: 'first delivery' },
      open: undefined,
    },
  );
});

test('the mirror renames and archives a root registered before its first send, and mirroring the send keeps both', async (t) => {
  await using database = await worldDatabase(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using pool = await mirrorPool(database.connectionString);
  await using app = await buildEveApp(
    fixture('mirror-fixture', 'mirror-leader-fixture'),
    { env, skipSandboxPrewarm: true, signal: t.signal },
  );
  await using eve = await app.serve(env, t.signal);
  const client = eveClient(eve.origin);
  await using mirror = await openMirror(pool, client);
  await using feed = recordedFeed(mirror);
  const { events } = feed;
  const store = new ContextStore(
    new PostgresDatabase(new NodePostgresQueryable(pool), { schema: 'public' }),
  );
  const root = { chatId: 'early-chat', userId: 'heidi' };
  const { session } = await client.sessions.create();
  const registration = { sessionId: session.id, conversation: root, agentName };
  await mirror.register(registration);

  await mirror.rename(root, 'Early');
  await mirror.archive(root);
  await mirror.register(registration);
  const before = AgentThread.fromMetadata(
    root,
    (await store.getChat(root.chatId))?.metadata,
  );
  await session.send('hello');
  await waitFor(async () => assert.equal(events.length, 4), {
    signal: t.signal,
  });

  assert.ok(before);
  assert.notStrictEqual(before.archivedAt, undefined);
  assert.notStrictEqual(before.titledAt, undefined);
  assert.equal(before.declarationName, agentName);
  assert.deepEqual(
    AgentThread.fromMetadata(
      root,
      (await store.getChat(root.chatId))?.metadata,
    )?.toMetadata(undefined),
    before.withPreview('hello').toMetadata(undefined),
  );
  assert.deepEqual(
    (await mirror.history(root.userId, { archived: true, agentName })).map(
      (item) => ({
        chatId: item.chatId,
        title: item.title,
        preview: item.preview,
        archivedAt: item.archivedAt,
      }),
    ),
    [
      {
        chatId: root.chatId,
        title: 'Early',
        preview: 'hello',
        archivedAt: before.archivedAt,
      },
    ],
  );
  assert.deepEqual(events, [
    { type: 'titled', conversation: root, title: 'Early' },
    { type: 'archived', conversation: root },
    { type: 'change', conversation: root, status: active },
    { type: 'change', conversation: root, status: idle },
  ]);
});

test('subscribe resolves once it listens, so a change committed right after it is fed, and session() carries the archive mark', async (t) => {
  await using database = await worldDatabase(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using app = await buildEveApp(fixture('parity-fixture'), {
    env,
    skipSandboxPrewarm: true,
    signal: t.signal,
  });
  await using eve = await app.serve(env, t.signal);
  await using pool = await mirrorPool(database.connectionString);
  await using mirror = await openMirror(pool, eveClient(eve.origin));
  const chat = { chatId: 'subscribed-chat', userId: 'judy' };
  const { session } = await eveClient(eve.origin).sessions.create();
  await mirror.register({
    sessionId: session.id,
    conversation: chat,
    agentName,
  });
  const stop = new AbortController();
  const deadline = setTimeout(() => stop.abort(), 5_000);
  try {
    const feed = await mirror.subscribe(stop.signal);
    await mirror.rename(chat, 'Named');
    const iterator = feed[Symbol.asyncIterator]();
    assert.deepEqual(await iterator.next(), {
      done: false,
      value: { type: 'titled', conversation: chat, title: 'Named' },
    });
  } finally {
    clearTimeout(deadline);
    stop.abort();
  }

  assert.equal((await mirror.session(chat)).archivedAt, undefined);
  await mirror.archive(chat);
  assert.equal(typeof (await mirror.session(chat)).archivedAt, 'number');
  await mirror.unarchive(chat);
  assert.equal((await mirror.session(chat)).archivedAt, undefined);
});

test('a session read is one snapshot: a turn that settles while the read runs shows in none of it', async (t) => {
  await using database = await worldDatabase(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using pool = await mirrorPool(database.connectionString);
  await using app = await buildEveApp(
    fixture('mirror-fixture', 'mirror-leader-fixture'),
    { env, skipSandboxPrewarm: true, signal: t.signal },
  );
  await using eve = await app.serve(env, t.signal);
  const client = eveClient(eve.origin);
  await using mirror = await openMirror(pool, client);
  const chat = { chatId: 'snapshot-chat', userId: 'heidi' };
  const { session } = await client.sessions.create();
  await mirror.register({
    sessionId: session.id,
    conversation: chat,
    agentName,
  });
  await session.send('slow one');
  await waitFor(
    async () =>
      assert.deepEqual(
        (await mirror.read(chat)).turns.map((turn) => turn.status),
        ['inProgress'],
      ),
    { signal: t.signal },
  );
  const waiting = (count: number) =>
    waitFor(
      async () => {
        const { rows } = await pool.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM pg_locks
            WHERE relation = 'eve_mirror_turns'::regclass AND NOT granted`,
        );
        assert.equal(rows[0]?.count, count);
      },
      { signal: t.signal },
    );

  // The line that settles the turn waits behind `holder`'s lock of the turns
  // table, `queued` asks for the same lock behind it, and the read waits
  // behind `queued` once it read the rest: when `holder` commits, the
  // settling line commits before the read reaches the turns table.
  await using holder = await connected(database.connectionString);
  await using queued = await connected(database.connectionString);
  await holder.query('BEGIN');
  await holder.query('LOCK TABLE eve_mirror_turns IN ACCESS EXCLUSIVE MODE');
  await waiting(1);
  await queued.query('BEGIN');
  const queuing = queued.query(
    'LOCK TABLE eve_mirror_turns IN ACCESS EXCLUSIVE MODE',
  );
  await waiting(2);
  const reading = mirror.read(chat);
  await waiting(3);
  await holder.query('COMMIT');
  await queuing;
  await queued.query('COMMIT');
  const read = await reading;
  assert.deepEqual(
    [read.status, read.turns.map((turn) => turn.status)],
    [active, ['inProgress']],
  );

  const settled = await mirror.read(chat);
  assert.deepEqual(
    [settled.status, settled.turns.map((turn) => turn.status)],
    [idle, ['completed']],
  );
});

test('session() is one snapshot: a delete that commits while it runs shows in none of it', async (t) => {
  await using database = await worldDatabase(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using pool = await mirrorPool(database.connectionString);
  await using app = await buildEveApp(
    fixture('mirror-fixture', 'mirror-leader-fixture'),
    { env, skipSandboxPrewarm: true, signal: t.signal },
  );
  await using eve = await app.serve(env, t.signal);
  const client = eveClient(eve.origin);
  await using mirror = await openMirror(pool, client);
  const chat = { chatId: 'snapshot-session', userId: 'ivan' };
  const { session } = await client.sessions.create();
  await mirror.register({
    sessionId: session.id,
    conversation: chat,
    agentName,
  });
  await session.send('hello');
  const before = await waitFor(
    async () => {
      const mirrored = await mirror.session(chat);
      assert.equal(mirrored.latest?.status, 'completed');
      return mirrored;
    },
    { signal: t.signal },
  );
  // Copy of the wait in 'a session read is one snapshot…' above.
  const waiting = (count: number) =>
    waitFor(
      async () => {
        const { rows } = await pool.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM pg_locks
            WHERE relation = 'eve_mirror_turns'::regclass AND NOT granted`,
        );
        assert.equal(rows[0]?.count, count);
      },
      { signal: t.signal },
    );

  // The delete waits behind `holder`'s lock of the turns table, `queued`
  // asks for the same lock behind it, and session() waits behind `queued`
  // once it read the registry row: when `holder` commits, the delete commits
  // before session() reaches the turns table and the chat.
  await using holder = await connected(database.connectionString);
  await using queued = await connected(database.connectionString);
  await holder.query('BEGIN');
  await holder.query('LOCK TABLE eve_mirror_turns IN ACCESS EXCLUSIVE MODE');
  const deleting = mirror.delete(chat);
  await waiting(1);
  await queued.query('BEGIN');
  const queuing = queued.query(
    'LOCK TABLE eve_mirror_turns IN ACCESS EXCLUSIVE MODE',
  );
  await waiting(2);
  const reading = mirror.session(chat);
  await waiting(3);
  await holder.query('COMMIT');
  await deleting;
  await queuing;
  await queued.query('COMMIT');
  assert.deepEqual(await reading, before);

  await assert.rejects(mirror.session(chat), ConversationNotFoundError);
});

test('a follow that commits no line waits before the next, twice as long each time, and a committed line starts the waits over', async (t) => {
  await using clock = new TestClock(t, Date.UTC(2026, 0, 1));
  await using database = await worldDatabase(t.signal);
  const env = worldEnv(database.connectionString, {});
  await using pool = await mirrorPool(database.connectionString);
  await using app = await buildEveApp(fixture('mirror-fixture'), {
    env,
    skipSandboxPrewarm: true,
    signal: t.signal,
  });
  await using first = await app.serve(env, t.signal);
  const chat = { chatId: 'paced-chat', userId: 'kate' };
  const { session } = await eveClient(first.origin).sessions.create();
  await using mirror = await openMirror(pool, eveClient(first.origin));
  // What the leader's requests meet: a server that takes the password, one that
  // refuses it, or none, while eve's client tries again.
  let server: 'admits' | 'refuses' | 'down' = 'refuses';
  /** A request that the server will refuse is on its way. */
  let refusing = false;
  await using leading = await openMirror(
    pool,
    new Client({
      baseUrl: first.origin,
      auth: {
        basic: {
          username: credentials.username,
          password: () => {
            refusing = server === 'refuses';
            return server === 'admits' ? credentials.password : 'wrong';
          },
        },
      },
    }),
  );
  await mirror.register({
    sessionId: session.id,
    conversation: chat,
    agentName,
  });
  await session.send('hello');

  const failures: { at: number; message: string }[] = [];
  const recordFailure = (warning: Error) => {
    if (getTestContext() !== t) return;
    refusing = false;
    failures.push({ at: clock.performance.now(), message: warning.message });
  };
  const leader = { clock, polls: 0 };
  type Fact = () => boolean | Promise<boolean>;
  /**
   * The leader has started a poll after its `polls`-th and has no refusal to
   * come, so its clock never runs ahead of a slow request; or `reached` holds.
   */
  const waitsAgain = (polls: number, reached: Fact) =>
    waitFor(
      async () =>
        assert.ok((leader.polls > polls && !refusing) || (await reached())),
      { signal: t.signal },
    );
  /** Moves the leader's clock, one of its polls at a time, until `reached`. */
  const step = async (reached: Fact) => {
    while (!(await reached())) {
      const { polls } = leader;
      await clock.tick(POLL_MS);
      await waitsAgain(polls, reached);
    }
  };
  const stop = new AbortController();
  process.on('warning', recordFailure);
  const running = leaders.run(leader, () => leading.run(stop.signal));
  try {
    await step(() => failures.length >= 5);

    const waits = failures
      .slice(1, 5)
      .map(({ at }, index) => at - failures[index].at);
    assert.ok(
      waits.every((wait, index) => wait >= 250 * 2 ** index),
      `the leader waited ${waits.join(', ')} ms between its first five follows`,
    );
    assert.match(failures[0].message, new RegExp(session.id));

    server = 'admits';
    await step(
      async () => (await mirror.session(chat)).latest?.status === 'completed',
    );
    const failed = failures.length;
    assert.equal(failed, 5);

    server = 'down';
    first.signal('SIGKILL', { to: 'group' });
    await first.ended;
    await using _restarted = await app
      .command(first.port, env)
      .start({ ready: { line: /Listening on/ }, signal: t.signal });
    server = 'refuses';
    await step(() => failures.length >= failed + 3);

    // The first ends the follow that committed the turn, so the next follow
    // starts at once; the sixth wait in a row would last 8 s or more.
    const again = failures.slice(failed).map(({ at }) => at);
    const failedAt = `the follows after the committed line failed at ${again.join(', ')} ms`;
    assert.ok(again[2] - again[0] < 4_000, failedAt);
    assert.ok(again[2] - again[1] >= 250, failedAt);
  } finally {
    process.off('warning', recordFailure);
    stop.abort();
    await running;
  }
});

/** A connection of its own to `connectionString`, ended on disposal. */
async function connected(connectionString: string) {
  const connection = new pg.Client({ connectionString });
  await connection.connect();
  return Object.assign(connection, {
    async [Symbol.asyncDispose]() {
      await connection.end();
    },
  });
}
