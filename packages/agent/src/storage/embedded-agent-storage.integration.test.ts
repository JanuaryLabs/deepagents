import { untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { open } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import { MockLanguageModelV4 } from 'ai/test';
import spawn from 'nano-spawn';
import assert from 'node:assert/strict';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { getTestContext, test } from 'node:test';

import {
  type AdmissionScope,
  AdmissionScopeError,
  type AgentPluginDefinition,
  AgentRuntime,
  EmbeddedAgentStorage,
  type SandboxIdleWake,
  type TurnRef,
  type Wake,
  defineAgent,
  defineStack,
} from '@deepagents/agent';
import {
  InterAgentCommunicationTypes,
  createInterAgentCommunication,
} from '@deepagents/team';

import { buildSandbox } from '../testing/build-sandbox.fixture.ts';
import { deliveredLater } from '../testing/delivered-later.fixture.ts';
import { textResult } from '../testing/stream-results.fixture.ts';
import { userTurn } from '../testing/user-turn.fixture.ts';
import { WarningsRecorder } from '../testing/warnings-recorder.fixture.ts';

const fixture = join(import.meta.dirname, 'embedded-crash.fixture.ts');

/** A turn with every part a TurnRef carries, so a delivery shows what the outbox kept. */
function childTurn(chatId: string): TurnRef {
  return {
    kind: 'message',
    streamId: `turn/${chatId}#1`,
    chatId,
    userId: 'user-1',
    message: {
      id: `${chatId}-task`,
      role: 'user',
      parts: [{ type: 'text', text: 'new task' }],
    },
    trigger: 'submit-message',
    elements: [],
  };
}

/** Writes a child chat, its stream, a trigger-turn mail and its turn through every bound part. */
async function admitChild(scope: AdmissionScope, chatId: string) {
  await scope.store.createChat({ id: chatId, userId: 'user-1' });
  await scope.mailboxStore.enqueue({
    ...createInterAgentCommunication({
      author: { chatId: 'root', userId: 'user-1' },
      recipient: { chatId, userId: 'user-1' },
      content: 'new task',
      type: InterAgentCommunicationTypes.NewTask,
    }),
    triggerTurn: true,
  });
  await scope.queue.push(childTurn(chatId));
  await scope.streams.createStream({
    id: `turn/${chatId}#1`,
    status: 'queued',
    createdAt: Date.UTC(2026, 0, 1),
    startedAt: null,
    finishedAt: null,
    cancelRequestedAt: null,
    error: null,
  });
}

/** What the storage's own parts read of `admitChild`'s four writes. */
async function admitted(storage: EmbeddedAgentStorage, chatId: string) {
  const conversation = { chatId, userId: 'user-1' };
  return {
    chat: (await storage.store.getChat(chatId))?.userId,
    stream: await storage.streams.store.getStreamStatus(`turn/${chatId}#1`),
    mail: await storage.mailboxStore.hasPendingTriggerTurn(conversation),
    turn: await storage.queue.getTurnActivity(conversation),
  };
}

const NOTHING = {
  chat: undefined,
  stream: undefined,
  mail: false,
  turn: 'idle',
};
const EVERYTHING = {
  chat: 'user-1',
  stream: 'queued',
  mail: true,
  turn: 'queued',
};

/** The warning the storage in `directory` emits when its background queue work fails with `failure`. */
const storageWarning = (directory: string, failure: string) => ({
  name: 'EmbeddedStorageWarning',
  code: 'DEEPAGENTS_ZUKHRUF_EMBEDDED_STORAGE_FAILED',
  detail: `directory: ${directory}`,
  message: `The embedded storage's background queue work failed with no caller left to take it: ${failure}`,
});

/**
 * Consumes `storage`'s turns until `streamId` has settled, then reads the
 * conversation's activity: a second job of the turn would still be queued.
 */
async function deliveries(
  storage: EmbeddedAgentStorage,
  turn: TurnRef,
  signal: AbortSignal,
) {
  const delivered: TurnRef[] = [];
  const settled: PromiseWithResolvers<void> = Promise.withResolvers();
  await using _consumer = await storage.queue.consume(
    async (claimed) => {
      delivered.push(claimed);
    },
    {
      onOrphaned: async (orphan, error) => {
        settled.reject(new Error(`${orphan.streamId} orphaned: ${error}`));
      },
      onSettled: async (done) => {
        if (done.streamId === turn.streamId) settled.resolve();
      },
    },
  );
  signal.addEventListener('abort', () => settled.reject(signal.reason));
  await settled.promise;
  return {
    delivered,
    afterwards: await storage.queue.getTurnActivity(turn),
  };
}

/**
 * The jobs that `queue` holds, and what `consumer` gets of them until it holds
 * none: a second job of one row would be waiting, and delivered, too.
 */
async function jobDeliveries<T>(
  storage: EmbeddedAgentStorage,
  queue: string,
  consumer: {
    consume(handler: (payload: T) => Promise<void>): Promise<AsyncDisposable>;
  },
  signal: AbortSignal,
) {
  const waiting = (await storage.boss.findJobs(queue)).map(({ id }) => id);
  const delivered: T[] = [];
  await using _consumer = await consumer.consume(async (payload) => {
    delivered.push(payload);
  });
  await waitFor(
    async () => assert.deepStrictEqual(await storage.boss.findJobs(queue), []),
    { interval: 20, signal },
  );
  return { waiting, delivered };
}

/**
 * Runs the crash fixture on `directory` until it prints `stop`, then SIGKILLs
 * it. Resolves with every line it printed: a line after `stop` is of work that
 * it did before the SIGKILL reached it.
 */
async function crashAt(directory: string, stop: string, signal: AbortSignal) {
  const subprocess = spawn(process.execPath, [fixture, directory, stop], {
    stdin: 'ignore',
  });
  const completed = Promise.allSettled([subprocess]);
  const child = await subprocess.nodeChildProcess;
  try {
    assert.ok(child.stdout);
    using lines = createInterface({ input: child.stdout, signal });
    const printed: string[] = [];
    for await (const line of lines) {
      printed.push(line);
      if (line === stop) child.kill('SIGKILL');
    }
    // The end of the test closes the lines too, and the fixture still runs then.
    signal.throwIfAborted();
    const [result] = await completed;
    assert.ok(
      printed.includes(stop),
      `fixture ended before "${stop}": ${String(result.status === 'rejected' ? result.reason : '')}`,
    );
    return printed;
  } finally {
    child.kill('SIGKILL');
    await completed;
  }
}

test('a directory of 7.122.3: initialize rejects and writes nothing until the ledger step of the README has run, then the same storage starts, the rows of every store read back and the turn left in the outbox runs once', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  using file = open(join(directory.path, 'zukhruf.sqlite'));
  file.exec(
    await readFile(
      join(import.meta.dirname, '../testing/embedded-7.122.3.fixture.sql'),
      'utf8',
    ),
  );
  const schema = file.prepare('SELECT * FROM sqlite_schema ORDER BY rowid');
  const ledger = file.prepare('SELECT * FROM zukhruf_schema_drift');
  const before = { schema: schema.all(), ledger: ledger.all() };

  await using storage = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await assert.rejects(
    storage.initialize(),
    /belongs to another declaration: chats \(table\) belongs to '@deepagents\/agent\/embedded-agent-storage'/,
  );
  const refused = { schema: schema.all(), ledger: ledger.all() };
  file.exec(`
    UPDATE zukhruf_schema_drift SET owner = CASE
      WHEN name IN ('streams', 'stream_chunks') OR name LIKE 'idx_streams_%' THEN '@deepagents/context/stream'
      WHEN name LIKE 'zukhruf_mailbox_%' THEN '@deepagents/agent/mailbox'
      WHEN name = 'zukhruf_deleted_conversations' THEN '@deepagents/agent/deleted-conversations'
      WHEN name LIKE 'zukhruf_admitted_messages%' THEN '@deepagents/agent/admitted-messages'
      WHEN name = 'zukhruf_sandbox_uses' THEN '@deepagents/agent/sandbox-uses'
      WHEN name LIKE 'zukhruf_%_outbox%' THEN '@deepagents/agent/turn-outbox'
      ELSE '@deepagents/context/store' END
    WHERE owner = '@deepagents/agent/embedded-agent-storage'`);
  await storage.initialize();
  const installed = schema.all();

  assert.deepStrictEqual(refused, before);
  // No table of the release was rebuilt: each row has its text and its root page.
  assert.deepStrictEqual(
    {
      kept: installed.slice(0, before.schema.length),
      made: installed
        .slice(before.schema.length)
        .map(({ name, sql }) => ({ name, sql })),
    },
    {
      kept: before.schema,
      made: [
        {
          name: 'zukhruf_sandbox_uses',
          // The published 7.129.0 made the table with the same text: with
          // another token in it the table of its files is stale.
          sql: `CREATE TABLE zukhruf_sandbox_uses (
    chat_id TEXT PRIMARY KEY,
    turn_id TEXT,
    used_at INTEGER NOT NULL
  )`,
        },
        { name: 'sqlite_autoindex_zukhruf_sandbox_uses_1', sql: null },
      ],
    },
  );
  assert.deepStrictEqual(
    {
      // Before the admission below, which sends the rows of the outbox too.
      turn: await deliveries(storage, childTurn('child'), t.signal),
      messages: (await storage.store.getMessages('child')).map(
        ({ id, data }) => ({ id, data }),
      ),
      found: (await storage.store.searchMessages('child', 'harbour')).map(
        ({ message }) => message.id,
      ),
      stream: await storage.streams.store.getStreamStatus('turn/child#0'),
      chunks: (await storage.streams.store.getChunks('turn/child#0')).map(
        ({ data }) => data,
      ),
      mail: (
        await storage.mailboxStore.drain({ chatId: 'child', userId: 'user-1' })
      ).map(({ id, content }) => ({ id, content })),
      deleted: await storage.deletedConversations.has('deleted'),
      digest: await storage.admit(
        { userId: 'user-1', treeId: 'root' },
        (scope) => scope.admittedMessages.digestOf('turn/child#0'),
      ),
    },
    {
      turn: { delivered: [childTurn('child')], afterwards: 'idle' },
      messages: [{ id: 'old-message', data: 'harbour' }],
      found: ['old-message'],
      stream: 'completed',
      chunks: [{ type: 'text-delta', id: 'text-1', delta: 'harbour' }],
      mail: [{ id: 'old-mail', content: 'the pier is open' }],
      deleted: true,
      digest:
        '48427463f9a2efcbd12444d1c0eecc569881ae8843dc269850a80afa296dba8b',
    },
  );
});

test('an admission whose work throws leaves none of its chat, stream, mail and turn; one that resolves commits all four', async () => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await using storage = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await storage.initialize();
  const tree = { userId: 'user-1', treeId: 'root' };

  const refusal = storage.admit(tree, async (scope) => {
    await admitChild(scope, 'refused');
    throw new Error('admission refused');
  });
  await assert.rejects(refusal, /admission refused/);
  const accepted = await storage.admit(tree, async (scope) => {
    await admitChild(scope, 'accepted');
    return 'accepted';
  });

  assert.deepStrictEqual(
    {
      accepted,
      refused: await admitted(storage, 'refused'),
      admitted: await admitted(storage, 'accepted'),
    },
    { accepted: 'accepted', refused: NOTHING, admitted: EVERYTHING },
  );
});

test('a write through the storage while an admission is open waits for it and survives its rollback', async () => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await using storage = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await storage.initialize();
  const entered: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  let seenInside: string | undefined;

  const refusal = storage.admit(
    { userId: 'user-1', treeId: 'root' },
    async (scope) => {
      await admitChild(scope, 'refused');
      entered.resolve();
      await release.promise;
      // node:sqlite writes when called, so a write that reached the connection is visible here.
      seenInside = (await scope.store.getChat('outside'))?.userId;
      throw new Error('admission refused');
    },
  );
  await entered.promise;
  const outside = storage.store.createChat({ id: 'outside', userId: 'user-1' });
  release.resolve();
  await assert.rejects(refusal, /admission refused/);
  await outside;

  assert.deepStrictEqual(
    {
      seenInside,
      outside: (await storage.store.getChat('outside'))?.userId,
      refused: await admitted(storage, 'refused'),
    },
    { seenInside: undefined, outside: 'user-1', refused: NOTHING },
  );
});

test("an admission's work that calls the storage itself fails with AdmissionScopeError instead of waiting for itself", async () => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await using storage = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await storage.initialize();
  const tree = { userId: 'user-1', treeId: 'root' };

  const throughStorage = storage.admit(tree, async (scope) => {
    await scope.store.createChat({ id: 'child', userId: 'user-1' });
    await storage.store.getChat('child');
  });
  const nested = storage.admit(tree, () =>
    storage.admit(tree, async () => 'inner'),
  );

  await assert.rejects(throughStorage, AdmissionScopeError);
  await assert.rejects(nested, AdmissionScopeError);
  assert.equal(await storage.store.getChat('child'), undefined);
});

test('a turn an admission pushed reaches a worker once, as does a turn pushed outside an admission', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await using storage = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await storage.initialize();
  const admittedTurn = childTurn('admitted');
  const pushedTurn = childTurn('pushed');

  // Each turn is delivered before the next push, so only its own relay trigger can move it.
  await storage.admit({ userId: 'user-1', treeId: 'root' }, (scope) =>
    scope.queue.push(admittedTurn),
  );
  const admitted = await deliveries(storage, admittedTurn, t.signal);
  await storage.queue.push(pushedTurn);
  const pushed = await deliveries(storage, pushedTurn, t.signal);

  assert.deepStrictEqual(
    { admitted, pushed },
    {
      admitted: { delivered: [admittedTurn], afterwards: 'idle' },
      pushed: { delivered: [pushedTurn], afterwards: 'idle' },
    },
  );
});

test('inside an admission a child whose turn waits in the outbox counts as queued', async () => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await using storage = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await storage.initialize();
  const child = { chatId: 'child', userId: 'user-1' };

  const activity = await storage.admit(
    { userId: 'user-1', treeId: 'root' },
    async (scope) => {
      const before = await scope.queue.getTurnActivity(child);
      await scope.queue.push(childTurn('child'));
      return { before, after: await scope.queue.getTurnActivity(child) };
    },
  );

  assert.deepStrictEqual(activity, { before: 'idle', after: 'queued' });
});

test('admissions run one at a time, of one tree or of two: the next starts after the last commits and sees its writes', async () => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await using storage = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await storage.initialize();
  const entered: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  const events: string[] = [];

  const holding = storage.admit(
    { userId: 'user-1', treeId: 'root' },
    async (scope) => {
      await scope.store.createChat({ id: 'first-child', userId: 'user-1' });
      events.push('first entered');
      entered.resolve();
      await release.promise;
      events.push('first done');
    },
  );
  await entered.promise;
  const sameTree = storage.admit(
    { userId: 'user-1', treeId: 'root' },
    async (scope) => {
      events.push('same tree entered');
      return (await scope.store.getChat('first-child'))?.userId;
    },
  );
  const otherTree = storage.admit(
    { userId: 'user-1', treeId: 'other' },
    async () => {
      events.push('other tree entered');
    },
  );
  // Both wait for the connection before the first admission is released.
  release.resolve();
  await holding;
  const seenBySameTree = await sameTree;
  await otherTree;

  assert.deepStrictEqual(
    { events, seenBySameTree },
    {
      events: [
        'first entered',
        'first done',
        'same tree entered',
        'other tree entered',
      ],
      seenBySameTree: 'user-1',
    },
  );
});

test('a process killed after an admission committed and before the relay pushed its turn: reopening pushes it, and it runs once', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await crashAt(directory.path, 'committed', t.signal);

  await using storage = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await storage.initialize();

  assert.deepStrictEqual(
    await deliveries(storage, childTurn('child'), t.signal),
    {
      delivered: [childTurn('child')],
      afterwards: 'idle',
    },
  );
});

test('a process killed after the relay pushed a turn and before it deleted the outbox row: reopening pushes the same job again, and the turn runs once', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await crashAt(directory.path, 'pushed', t.signal);

  await using storage = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await storage.initialize();

  assert.deepStrictEqual(
    await deliveries(storage, childTurn('child'), t.signal),
    {
      delivered: [childTurn('child')],
      afterwards: 'idle',
    },
  );
});

test('a process killed after the relay sent a settle intent and before it deleted the outbox row: reopening sends the same job again, and the intent is delivered once', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await crashAt(directory.path, 'settle-sent', t.signal);

  await using storage = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await storage.initialize();
  const settleQueue = await storage.settleQueue('notify');
  // `initialize` has drained the outbox: a row left here was not sent again.
  using file = open(join(directory.path, 'zukhruf.sqlite'));

  assert.deepStrictEqual(
    {
      outboxed: file.prepare('SELECT job_id FROM zukhruf_settle_outbox').all(),
      ...(await jobDeliveries(
        storage,
        'zukhruf-turns-settle-notify',
        settleQueue,
        t.signal,
      )),
    },
    {
      outboxed: [],
      waiting: ['0190a0a0-0000-7000-8000-000000000001'],
      delivered: [
        {
          conversation: { chatId: 'child', userId: 'user-1' },
          turnId: 'turn/child#1',
        },
      ],
    },
  );
});

test('a process killed after the relay sent a sandbox idle wake and before it deleted the outbox row: reopening sends the same job again, and the wake is delivered once at its due time', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await crashAt(directory.path, 'wake-sent', t.signal);

  await using storage = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await storage.initialize();
  // `initialize` has drained the outbox: a row left here was not sent again.
  using file = open(join(directory.path, 'zukhruf.sqlite'));
  const outboxed = file.prepare('SELECT job_id FROM zukhruf_wake_outbox').all();
  const { waiting, delivered } = await jobDeliveries(
    storage,
    'zukhruf-turns-sandbox-idle',
    storage.sandboxIdleWakes,
    t.signal,
  );

  // The fixture takes the due time from its clock; the job's own is the same.
  const scheduledFor = delivered.at(0)?.runAt.getTime();
  const id = '0190a0a0-0000-7000-8000-000000000002';
  assert.deepStrictEqual(
    { outboxed, waiting, delivered },
    {
      outboxed: [],
      waiting: [id],
      delivered: [
        {
          id,
          runAt: new Date(scheduledFor ?? Number.NaN),
          data: {
            conversation: { chatId: 'child', userId: 'user-1' },
            turnId: 'turn/child#1',
            scheduledFor,
          },
        },
      ],
    },
  );
});

test('ten kills inside a checkpoint of the queue database, one process after another on one directory: each next open succeeds, and every committed turn is delivered once', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  const committed: string[] = [];
  let rounds = 0;
  let killsInside = 0;
  while (killsInside < 10) {
    const printed = await crashAt(directory.path, 'checkpoint', t.signal);
    rounds++;
    committed.push(...printed.filter((line) => line.startsWith('committed ')));
    // A SIGKILL that came after the checkpoint tested none, but the turns of its round count.
    if (!printed.includes('checkpointed')) killsInside++;
  }

  await using storage = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await storage.initialize();
  const { waiting, delivered } = await jobDeliveries<TurnRef>(
    storage,
    'zukhruf-turns',
    {
      consume: (handler) =>
        storage.queue.consume(handler, {
          concurrency: 10,
          onOrphaned: async (orphan, error) =>
            assert.fail(`${orphan.streamId} orphaned: ${error}`),
          onSettled: async () => undefined,
        }),
    },
    t.signal,
  );

  assert.deepStrictEqual(
    {
      waiting: waiting.length,
      delivered: delivered
        .map(({ streamId }) => `committed ${streamId}`)
        .toSorted(),
    },
    // The fixture commits six turns in a round.
    { waiting: rounds * 6, delivered: committed.toSorted() },
  );
});

/** What the crash fixture prints on `directory` as `stop`, one of the two that end by themselves. */
async function printedBy(
  directory: string,
  stop: 'open' | 'damaged',
  signal: AbortSignal,
) {
  const subprocess = spawn(process.execPath, [fixture, directory, stop], {
    stdin: 'ignore',
  });
  const completed = Promise.allSettled([subprocess]);
  const child = await subprocess.nodeChildProcess;
  try {
    return (await untilAborted(subprocess, signal)).stdout;
  } finally {
    child.kill('SIGKILL');
    await completed;
  }
}

test('a second process cannot open a directory the storage has open, and opens it once the storage is disposed', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  const storage = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await storage.initialize();

  let whileOpen: string;
  try {
    whileOpen = await printedBy(directory.path, 'open', t.signal);
  } finally {
    await storage[Symbol.asyncDispose]();
  }
  const afterDispose = await printedBy(directory.path, 'open', t.signal);

  assert.deepStrictEqual(
    { whileOpen, afterDispose },
    {
      whileOpen: `EmbeddedAgentStorageInUseError: EmbeddedAgentStorage: ${JSON.stringify(directory.path)} is open in another EmbeddedAgentStorage; one storage at a time may open a directory`,
      afterDispose: 'opened',
    },
  );
});

test('a process killed while it holds the storage open leaves the directory free to open', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await crashAt(directory.path, 'opened', t.signal);

  await using storage = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await storage.initialize();

  assert.equal(await storage.store.getChat('child'), undefined);
});

test("a turn whose push fails because pg-boss's schema is gone is reported as a warning, kept, and delivered once by the next start", async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await using storage = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await storage.initialize();
  const turn = childTurn('child');
  // Platform setup no storage operation exposes: pg-boss stops, so only the
  // relay reaches its schema, and the schema is dropped under it.
  await storage.boss.stop({ graceful: false });
  await storage.queueDatabase.queryable.query('DROP SCHEMA pgboss CASCADE', []);
  using warnings = new WarningsRecorder(t, getTestContext);
  const warning = warnings.first();

  await storage.admit({ userId: 'user-1', treeId: 'root' }, (scope) =>
    scope.queue.push(turn),
  );
  const reported = await warning;
  assert.ok(Error.isError(reported));
  await storage[Symbol.asyncDispose]();
  await using reopened = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await reopened.initialize();

  assert.deepStrictEqual(
    {
      reported: Object.assign({}, reported, { message: reported.message }),
      // A turn the reopened storage never pushes would wait for the whole test timeout.
      deliveries: await deliveries(reopened, turn, t.signal),
    },
    {
      reported: storageWarning(
        directory.path,
        'relation "pgboss.job_common" does not exist',
      ),
      deliveries: { delivered: [turn], afterwards: 'idle' },
    },
  );
});

test("a failure of the queue's pg-boss with no caller to take it is reported as a warning", async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await using storage = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await storage.initialize();
  using warnings = new WarningsRecorder(t, getTestContext);
  const warning = warnings.first();

  // Platform setup no storage operation exposes: the schema is dropped under
  // pg-boss, whose own polling then fails.
  await storage.queueDatabase.queryable.query('DROP SCHEMA pgboss CASCADE', []);
  const reported = await warning;
  assert.ok(Error.isError(reported));
  await storage[Symbol.asyncDispose]();

  assert.deepStrictEqual(
    Object.assign({}, reported, {
      // Which of its polls comes first is pg-boss's own.
      message: reported.message.replace(/"pgboss\.\w+"/, 'polled'),
    }),
    storageWarning(directory.path, 'relation polled does not exist'),
  );
});

test("a damaged queue directory: initialize rejects with PGlite's own error, as does a second call, the disposal resolves, and a new storage gets the directory; once the queue directory is moved away it starts, keeps the chats, delivers once the turn that the outbox holds, and has lost the turn that pg-boss held", async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  {
    await using healthy = new EmbeddedAgentStorage({
      directory: directory.path,
    });
    await healthy.initialize();
    await healthy.store.createChat({ id: 'kept', userId: 'user-1' });
    await healthy.queue.push(childTurn('sent'));
  }
  // Leaves the turn of the chat 'child' in the outbox.
  await crashAt(directory.path, 'committed', t.signal);
  const queueDirectory = join(directory.path, 'zukhruf.queue');
  await writeFile(
    join(queueDirectory, 'global', 'pg_control'),
    Buffer.alloc(8192),
  );
  // In a process of its own: PGlite sets the exit code of the process in
  // which a directory does not open.
  const damaged: unknown = JSON.parse(
    await printedBy(directory.path, 'damaged', t.signal),
  );
  await rename(queueDirectory, join(directory.path, 'damaged.queue'));
  await using storage = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await storage.initialize();

  const refusal = 'Error: PGlite failed to initialize properly';
  assert.deepStrictEqual(
    {
      damaged,
      chat: (await storage.store.getChat('kept'))?.userId,
      sent: await storage.queue.getTurnActivity(childTurn('sent')),
      outboxed: await deliveries(storage, childTurn('child'), t.signal),
    },
    {
      damaged: {
        pglites: [refusal, refusal],
        failures: [refusal, refusal],
        chat: 'user-1',
      },
      chat: 'user-1',
      sent: 'idle',
      outboxed: { delivered: [childTurn('child')], afterwards: 'idle' },
    },
  );
});

test('a sandbox idle wake scheduled before the storage closed waits on the queue named after the turn queue and reaches a consumer after it reopens', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  const runAt = new Date(Date.now() - 1_000);
  const wake: Wake<SandboxIdleWake> = {
    id: crypto.randomUUID(),
    runAt,
    data: {
      conversation: { chatId: 'child', userId: 'user-1' },
      turnId: 'turn/child#1',
      scheduledFor: runAt.getTime(),
    },
  };
  {
    await using closed = new EmbeddedAgentStorage({
      directory: directory.path,
      queue: { queue: 'tree-a' },
    });
    await closed.initialize();
    await closed.sandboxIdleWakes.schedule(wake);
  }

  await using storage = new EmbeddedAgentStorage({
    directory: directory.path,
    queue: { queue: 'tree-a' },
  });
  await storage.initialize();
  const waiting = await storage.boss.findJobs('tree-a-sandbox-idle', {
    id: wake.id,
  });
  const delivered = Promise.withResolvers<Wake<SandboxIdleWake>>();
  t.signal.addEventListener('abort', () => delivered.reject(t.signal.reason));
  await using _consumer = await storage.sandboxIdleWakes.consume(
    async (received) => delivered.resolve(received),
  );

  assert.deepStrictEqual(
    {
      waiting: waiting.map((job) => job.data),
      delivered: await delivered.promise,
    },
    { waiting: [wake.data], delivered: wake },
  );
});

test('a runtime whose stack only builds the storage, on a directory that is not there yet, starts it before the plugins and runs one turn', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await using storage = new EmbeddedAgentStorage({
    directory: join(directory.path, 'new', 'agent'),
  });
  const model = { calls: 0 };
  const conversation = { chatId: 'first', userId: 'user-1' };
  let seenByPlugin: string | undefined;

  await using host = await countingHost(storage, model, [
    {
      name: 'reads-the-queue',
      create: () => ({
        initialize: async () => {
          seenByPlugin = await storage.queue.getTurnActivity(conversation);
        },
      }),
    },
  ]);
  await using _worker = await host.work();
  const turn = await host.enqueue(conversation, userTurn('t-1', 'hello'));
  const chunks = await untilAborted(Array.fromAsync(turn.stream), t.signal);

  assert.deepStrictEqual(
    {
      text: chunks.flatMap((chunk) =>
        chunk.type === 'text-delta' ? [chunk.delta] : [],
      ),
      status: await storage.streams.store.getStreamStatus(turn.id),
      calls: model.calls,
      seenByPlugin,
    },
    {
      text: ['done'],
      status: 'completed',
      calls: 1,
      seenByPlugin: 'idle',
    },
  );
});

test('two first admissions and a settle queue at once on a storage that nobody initialized wait for its one start, and each turn is delivered once', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await using storage = new EmbeddedAgentStorage({ directory: directory.path });
  const turns = [childTurn('first'), childTurn('second')];

  await Promise.all([
    storage.settleQueue('notify'),
    ...turns.map(({ chatId }) =>
      storage.admit({ userId: 'user-1', treeId: chatId }, (scope) =>
        admitChild(scope, chatId),
      ),
    ),
  ]);
  const stored = [
    await admitted(storage, 'first'),
    await admitted(storage, 'second'),
  ];

  assert.deepStrictEqual(
    { stored, ...(await deliveries(storage, turns[1], t.signal)) },
    {
      stored: [EVERYTHING, EVERYTHING],
      // In the order of the admissions, so the first has settled too.
      delivered: turns,
      afterwards: 'idle',
    },
  );
});

test('the first verb of a storage that nobody initialized, on a directory whose outbox holds a turn, waits for the start that sends it, and the turn is delivered once', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await crashAt(directory.path, 'committed', t.signal);
  await using storage = new EmbeddedAgentStorage({ directory: directory.path });
  const turn = childTurn('child');

  const current = await untilAborted(
    storage.queue.getCurrentTurn(turn),
    t.signal,
  );
  using file = open(join(directory.path, 'zukhruf.sqlite'));
  const outboxed = file.prepare('SELECT job_id FROM zukhruf_turn_outbox').all();

  assert.deepStrictEqual(
    { current, outboxed, ...(await deliveries(storage, turn, t.signal)) },
    { current: turn, outboxed: [], delivered: [turn], afterwards: 'idle' },
  );
});

test('a storage that is disposed and was never started frees its directory, and until then a second one throws and a store verb makes its tables', async () => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  const options = { directory: directory.path };
  {
    await using cold = new EmbeddedAgentStorage(options);
    await cold.store.createChat({ id: 'cold', userId: 'user-1' });
    assert.throws(() => new EmbeddedAgentStorage(options), {
      name: 'EmbeddedAgentStorageInUseError',
      directory: directory.path,
    });
  }

  await using storage = new EmbeddedAgentStorage(options);

  assert.equal((await storage.store.getChat('cold'))?.userId, 'user-1');
});

test('a storage disposed while it starts frees its directory, and the next one starts', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  const options = { directory: directory.path };
  const stopped = new EmbeddedAgentStorage(options);
  const start = Promise.allSettled([stopped.initialize()]);

  await stopped[Symbol.asyncDispose]();
  await untilAborted(start, t.signal);
  await using storage = new EmbeddedAgentStorage(options);
  await storage.initialize();

  assert.equal(await storage.store.getChat('child'), undefined);
});

test('queueDatabase gives rows, commits a transaction whose work resolves, and rolls back one whose work throws or hides a failed statement', async () => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await using storage = new EmbeddedAgentStorage({ directory: directory.path });
  const { queueDatabase } = storage;
  await queueDatabase.queryable.query(
    'CREATE TABLE notes (id text PRIMARY KEY)',
    [],
  );
  const insert = (id: string) =>
    ['INSERT INTO notes (id) VALUES ($1)', [id]] as const;

  await queueDatabase.transaction(async ({ queryable }) => {
    await queryable.query(...insert('kept'));
    await queryable.transaction((inner) => inner.query(...insert('inner')));
  });
  await assert.rejects(
    queueDatabase.transaction(async ({ queryable }) => {
      await queryable.query(...insert('thrown'));
      throw new Error('work failed');
    }),
    /work failed/,
  );
  await assert.rejects(
    queueDatabase.transaction(async ({ queryable }) => {
      await queryable.query(...insert('hidden'));
      await Promise.allSettled([queryable.query(...insert('kept'))]);
    }),
    { name: 'PostgresUniqueConstraintViolationError' },
  );
  const ended = await queueDatabase.transaction(async ({ queryable }) => ({
    queryable,
  }));
  await assert.rejects(ended.queryable.query(...insert('late')), {
    name: 'PostgresTransactionAlreadyClosedError',
  });

  assert.deepStrictEqual(
    await queueDatabase.queryable.query('SELECT id FROM notes ORDER BY id', []),
    [{ id: 'inner' }, { id: 'kept' }],
  );
});

test('a transaction of queueDatabase whose savepoint undid a failed statement commits what it did before and after it', async () => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await using storage = new EmbeddedAgentStorage({ directory: directory.path });
  const { queueDatabase } = storage;
  await queueDatabase.queryable.query(
    'CREATE TABLE notes (id text PRIMARY KEY)',
    [],
  );
  const insert = (id: string) =>
    ['INSERT INTO notes (id) VALUES ($1)', [id]] as const;

  await queueDatabase.transaction(async ({ queryable }) => {
    await queryable.query(...insert('before'));
    await queryable.query('SAVEPOINT duplicate', []);
    await assert.rejects(queryable.query(...insert('before')), {
      name: 'PostgresUniqueConstraintViolationError',
    });
    await queryable.query('ROLLBACK TO SAVEPOINT duplicate', []);
    await queryable.query(...insert('after'));
  });

  assert.deepStrictEqual(
    await queueDatabase.queryable.query('SELECT id FROM notes ORDER BY id', []),
    [{ id: 'after' }, { id: 'before' }],
  );
});

const LOST_TURN_ERROR = 'turn lost: its queue job was deleted before it ran';

/** A host on `storage` whose model answers every turn and counts its calls in `model`. */
function countingHost(
  storage: EmbeddedAgentStorage,
  model: { calls: number },
  plugins: AgentPluginDefinition[] = [],
) {
  return new AgentRuntime(
    defineAgent({
      name: 'root',
      model: new MockLanguageModelV4({
        doStream: async () => {
          model.calls++;
          return textResult('done');
        },
      }),
      sandbox: buildSandbox(),
      instructions: [],
      plugins,
    }),
  ).initialize(defineStack(async () => ({ storage, clock: globalThis })));
}

/**
 * Waits for the turn queue's job of `streamId`, then past its retention, and
 * runs pg-boss maintenance, which deletes it. Maintenance runs again only
 * after pg-boss's maintenance interval, hours by default, so it runs once.
 */
async function retentionDeletes(
  storage: EmbeddedAgentStorage,
  streamId: string,
  signal: AbortSignal,
) {
  const job = await waitFor(
    async () => {
      const found = (
        await storage.boss.findJobs('zukhruf-turns', { data: { streamId } })
      ).at(0);
      assert.ok(found);
      return found;
    },
    { interval: 20, signal },
  );
  await deliveredLater(
    storage.boss,
    new Date(job.keepUntil.getTime() + 100),
    signal,
  );
  await storage.boss.supervise('zukhruf-turns');
  assert.deepStrictEqual(
    await storage.boss.findJobs('zukhruf-turns', { data: { streamId } }),
    [],
  );
}

test("a worker's startup sweep keeps a queued turn whose outbox row the relay has not deleted, though retention deleted its job, and reopening runs it once", async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  const turn = childTurn('child');
  const model = { calls: 0 };
  let afterSweep: string | undefined;
  {
    await using storage = new EmbeddedAgentStorage({
      directory: directory.path,
    });
    await storage.initialize();
    await using host = await countingHost(storage, model);
    await storage.boss.updateQueue('zukhruf-turns', { retentionSeconds: 1 });
    // Platform setup no storage operation exposes, as embedded-crash.fixture.ts
    // does at `pushed`: an open PGlite transaction holds the relay's push
    // until a second connection holds SQLite's write lock, so the relay pushes
    // the job and then, after its connection's busy timeout, fails to delete
    // its outbox row. Reopening would push the row before any worker starts,
    // so only a live storage shows the sweep a turn the outbox still holds.
    const queueHeld: PromiseWithResolvers<void> = Promise.withResolvers();
    const queueReleased: PromiseWithResolvers<void> = Promise.withResolvers();
    void storage.queueDatabase.transaction(async () => {
      queueHeld.resolve();
      await queueReleased.promise;
    });
    await queueHeld.promise;
    await storage.admit({ userId: 'user-1', treeId: 'root' }, async (scope) => {
      await scope.store.createChat({ id: turn.chatId, userId: 'user-1' });
      await scope.queue.push(turn);
      await scope.streams.createStream({
        id: turn.streamId,
        status: 'queued',
        createdAt: Date.UTC(2026, 0, 1),
        startedAt: null,
        finishedAt: null,
        cancelRequestedAt: null,
        error: null,
      });
    });
    {
      using writer = open(join(directory.path, 'zukhruf.sqlite'), {
        timeout: 0,
      });
      writer.exec('BEGIN IMMEDIATE');
      using warnings = new WarningsRecorder(t, getTestContext);
      const warning = warnings.first();
      queueReleased.resolve();
      const refused = await warning;
      assert.ok(Error.isError(refused));
      assert.equal(
        refused.message,
        storageWarning(directory.path, 'database is locked').message,
      );
    }
    await retentionDeletes(storage, turn.streamId, t.signal);

    await using _worker = await host.work();
    afterSweep = await storage.streams.store.getStreamStatus(turn.streamId);
  }
  await using reopened = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await reopened.initialize();
  await using restarted = await countingHost(reopened, model);
  await using _worker = await restarted.work();
  await waitFor(
    async () =>
      assert.equal(
        await reopened.streams.store.getStreamStatus(turn.streamId),
        'completed',
      ),
    { signal: t.signal },
  );

  assert.deepStrictEqual(
    {
      afterSweep,
      calls: model.calls,
      afterwards: await reopened.queue.getTurnActivity(turn),
    },
    { afterSweep: 'queued', calls: 1, afterwards: 'idle' },
  );
});

test("a worker's startup sweep fails a turn the relay pushed whose job retention deleted, so its watch() stream ends with the lost-turn error", async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'embedded-storage-',
  );
  await using storage = new EmbeddedAgentStorage({
    directory: directory.path,
  });
  await storage.initialize();
  const model = { calls: 0 };
  await using host = await countingHost(storage, model);
  await storage.boss.updateQueue('zukhruf-turns', { retentionSeconds: 1 });

  const queued = await host.enqueue(
    { chatId: 'lost', userId: 'user-1' },
    userTurn('t-1', 'lost me'),
  );
  await retentionDeletes(storage, queued.id, t.signal);
  await using _worker = await host.work();

  assert.deepStrictEqual(
    {
      chunks: await untilAborted(Array.fromAsync(queued.stream), t.signal),
      calls: model.calls,
    },
    {
      chunks: [{ type: 'error', errorText: LOST_TURN_ERROR }],
      calls: 0,
    },
  );
});
