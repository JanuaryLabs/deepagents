/**
 * Process the embedded-storage tests open the storage in. It opens the
 * storage in argv[2] and acts as argv[3] names:
 * - `open`: prints `opened`, or the name and message of the error when another
 *   storage has the directory, then disposes the storage and exits.
 * - `damaged`: the queue directory does not open. It prints, as JSON, what
 *   two PGlites alone say of it, what two `initialize` calls of one storage end
 *   with, and the owner of the chat 'kept' that a second storage reads once the
 *   first is disposed.
 *
 * Every other name stops at that point, prints the name, and waits to be
 * SIGKILLed:
 * - `opened`: the storage is initialized; nothing else happened.
 * - `committed`: it admitted one child turn; the admission committed and its turn waits in the outbox;
 *   pg-boss never received it.
 * - `pushed`, `settle-sent`, `wake-sent`: it admitted a child turn, a settle
 *   intent or a sandbox idle wake; pg-boss holds its job and its outbox row is
 *   still there. The process fails when the relay fails before pg-boss has the job.
 * - `checkpoint`: it pushed three turns that pg-boss holds and admitted three
 *   more, printed `committed <stream id>` for each, and a checkpoint of
 *   pg-boss's database has written the first of its pages. It prints
 *   `checkpointed` when that checkpoint ends before the SIGKILL.
 */
import { PGlite } from '@electric-sql/pglite';
import { open } from '@zukhruf/sqlite-open';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';

import {
  type AdmissionScope,
  EmbeddedAgentStorage,
  EmbeddedAgentStorageInUseError,
  type TurnRef,
} from '@deepagents/agent';

// The process that started this one can die at each point below, also by a
// SIGKILL that runs no `finally`: this process then ends itself.
const ownerPid = process.ppid;
setInterval(() => {
  if (process.ppid !== ownerPid) process.exit(0);
}, 100);

const {
  positionals: [directory, stop],
} = parseArgs({ allowPositionals: true });
const child = { chatId: 'child', userId: 'user-1' };

function makeTurn(chatId: string): TurnRef {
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

/** What a stop admits: the outbox table of its row, and the queue its job goes to. */
interface OutboxedWork {
  readonly table: string;
  readonly queue: string;
  readonly admit: (scope: AdmissionScope) => Promise<void>;
}

// The tests expect the exact turn, intent and wake of these back from the reopened storage.
const childTurn: OutboxedWork = {
  table: 'zukhruf_turn_outbox',
  queue: 'zukhruf-turns',
  admit: (scope) => scope.queue.push(makeTurn(child.chatId)),
};
const settleIntent: OutboxedWork = {
  table: 'zukhruf_settle_outbox',
  queue: 'zukhruf-turns-settle-notify',
  admit: (scope) =>
    scope.settleIntents.record(
      'notify',
      '0190a0a0-0000-7000-8000-000000000001',
      { conversation: child, turnId: 'turn/child#1' },
    ),
};
const idleWake: OutboxedWork = {
  table: 'zukhruf_wake_outbox',
  queue: 'zukhruf-turns-sandbox-idle',
  admit: (scope) => {
    const runAt = new Date(Date.now() - 1_000);
    return scope.sandboxIdleWakes.schedule({
      id: '0190a0a0-0000-7000-8000-000000000002',
      runAt,
      data: {
        conversation: child,
        turnId: 'turn/child#1',
        scheduledFor: runAt.getTime(),
      },
    });
  },
};
const admissions = new Map([
  ['committed', childTurn],
  ['pushed', childTurn],
  ['settle-sent', settleIntent],
  ['wake-sent', idleWake],
]);
const stops = ['open', 'damaged', 'opened', 'checkpoint', ...admissions.keys()];
if (!directory || !stop || !stops.includes(stop)) {
  throw new Error(
    `usage: embedded-crash.fixture.ts <directory> ${stops.join('|')}`,
  );
}

if (stop === 'open') {
  try {
    await using storage = new EmbeddedAgentStorage({ directory });
    await storage.initialize();
    console.log('opened');
  } catch (error) {
    if (!(error instanceof EmbeddedAgentStorageInUseError)) throw error;
    console.log(`${error.name}: ${error.message}`);
  }
  process.exit(0);
}

if (stop === 'damaged') {
  const failure = (start: Promise<void>) => start.then(() => 'started', String);
  const damaged = new EmbeddedAgentStorage({ directory });
  // A stack can wait for other parts before anybody asks for the storage's
  // start, and the storage's own PGlite fails meanwhile. The first of these may
  // fail before it; the second opens the directory only after the first failed,
  // so the storage's own, which began before both, has failed by then.
  const openAlone = () =>
    failure(new PGlite(join(directory, 'zukhruf.queue')).waitReady);
  const pglites = [await openAlone(), await openAlone()];
  const failures = [
    await failure(damaged.initialize()),
    await failure(damaged.initialize()),
  ];
  await damaged[Symbol.asyncDispose]();
  {
    await using next = new EmbeddedAgentStorage({ directory });
    const chat = (await next.store.getChat('kept'))?.userId;
    console.log(JSON.stringify({ pglites, failures, chat }));
  }
  process.exit(0);
}

const storage = new EmbeddedAgentStorage({ directory });
await storage.initialize();
if (stop === 'checkpoint') await checkpointAfterTurns(storage);
const work = admissions.get(stop);
if (!work) await waitToBeKilled(stop);
else await crashAfter(work, storage, directory, stop);

async function crashAfter(
  { table, queue, admit }: OutboxedWork,
  storage: EmbeddedAgentStorage,
  directory: string,
  stop: string,
): Promise<never> {
  // The host that runs the follow-up opens its queue before a turn settles.
  await storage.settleQueue('notify');

  // Platform setup no storage operation exposes: an open PGlite transaction
  // holds pg-boss's database, so the relay's send waits behind it.
  const queueHeld: PromiseWithResolvers<void> = Promise.withResolvers();
  const queueReleased: PromiseWithResolvers<void> = Promise.withResolvers();
  void storage.queueDatabase.transaction(async () => {
    queueHeld.resolve();
    await queueReleased.promise;
  });
  await queueHeld.promise;

  await storage.admit({ userId: 'user-1', treeId: 'root' }, admit);
  if (stop === 'committed') return waitToBeKilled(stop);

  // Platform setup no storage operation exposes: a second connection holds
  // SQLite's write lock, so the relay's delete after the send fails.
  const writer = open(join(directory, 'zukhruf.sqlite'), { timeout: 0 });
  writer.exec('BEGIN IMMEDIATE');
  const relayFailures: Error[] = [];
  process.on('warning', (warning) => {
    if (warning.name === 'EmbeddedStorageWarning') relayFailures.push(warning);
  });
  queueReleased.resolve();
  for (;;) {
    // Read before the jobs: the delete that the lock refuses fails too, after the send.
    const failure = relayFailures.at(0);
    const jobs = await storage.boss.findJobs(queue);
    if (jobs.length > 0) break;
    if (failure) throw failure;
    await new Promise((resolve) => void setTimeout(resolve, 50));
  }
  // The held write lock refuses the relay's delete, so the row must still be there.
  const { rows } = z
    .object({ rows: z.number() })
    .parse(writer.prepare(`SELECT count(*) AS rows FROM ${table}`).get());
  if (rows !== 1)
    throw new Error(
      `expected the outbox row to survive the send, found ${rows}`,
    );
  return waitToBeKilled(stop);
}

async function checkpointAfterTurns(
  storage: EmbeddedAgentStorage,
): Promise<never> {
  // Platform setup no storage operation exposes: 30 MB of new pages, so the
  // checkpoint still writes for some milliseconds when the SIGKILL comes.
  const { queryable } = storage.queueDatabase;
  await queryable.query('DROP TABLE IF EXISTS new_pages', []);
  await queryable.query(
    `CREATE TABLE new_pages AS
      SELECT repeat('x', 1000) AS filler FROM generate_series(1, 30000)`,
    [],
  );
  // A chat of its own for each turn, so no turn waits for one of an earlier process.
  for (let count = 0; count < 3; count++) {
    const turn = makeTurn(randomUUID());
    await storage.queue.push(turn);
    console.log(`committed ${turn.streamId}`);
  }
  // The relay may still have to send these when the checkpoint starts.
  for (let count = 0; count < 3; count++) {
    const turn = makeTurn(randomUUID());
    await storage.admit({ userId: 'user-1', treeId: 'root' }, (scope) =>
      scope.queue.push(turn),
    );
    console.log(`committed ${turn.streamId}`);
  }
  return storage.queueDatabase.transaction(async (transaction) => {
    // Platform setup no storage operation exposes: PGlite writes its files with
    // `fs.writeSync`, and this transaction holds the database, so the next write
    // is the checkpoint's first. A line printed before the statement is read,
    // and the process killed, before the checkpoint starts.
    const { writeSync } = fs;
    fs.writeSync = (...write: unknown[]) => {
      fs.writeSync = writeSync;
      // A write to a pipe is synchronous: the test reads it while the checkpoint goes on.
      console.log('checkpoint');
      return z.number().parse(Reflect.apply(writeSync, fs, write));
    };
    await transaction.queryable.query('CHECKPOINT', []);
    return waitToBeKilled('checkpointed');
  });
}

/** Prints `point`, then never resolves: the test SIGKILLs this process. */
async function waitToBeKilled(point: string): Promise<never> {
  console.log(point);
  return new Promise<never>(() => undefined);
}
