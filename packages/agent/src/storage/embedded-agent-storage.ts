import { PGlite } from '@electric-sql/pglite';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { FileLock } from '@zukhruf/fs';
import { open } from '@zukhruf/sqlite-open';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import pMemoize from 'p-memoize';
import { PgBoss, fromPglite } from 'pg-boss';

import {
  ContextStore,
  PollingChangeSource,
  StreamManager,
  StreamStore,
} from '@deepagents/context';
import {
  DeletedConversationStore,
  type DeletedConversations,
} from '@deepagents/sessions';
import { MailboxStore } from '@deepagents/team';

import { AdmittedMessageStore } from '../admitted-messages/store.ts';
import {
  PgBossSettleQueue,
  settleQueueName,
} from '../queue/pg-boss.settle-queue.ts';
import {
  PgBossTurnQueue,
  type PgBossTurnQueueOptions,
} from '../queue/pg-boss.turn-queue.ts';
import type { SettleQueue } from '../queue/settle-intent.ts';
import type { TurnQueue } from '../queue/turn-queue.ts';
import type { WakeScheduler } from '../queue/wake-scheduler.ts';
import { SandboxUseStore } from '../sandbox-uses/store.ts';
import type { SandboxIdleWake } from '../sandbox/sandbox-idle-wake.ts';
import {
  type AdmissionScope,
  AgentStorage,
  type AgentTree,
} from './agent-storage.ts';
import { OutboxRelay } from './outbox-relay.ts';
import { OutboxTurnQueue } from './outbox-turn-queue.ts';
import { OUTBOX, SettleOutbox, TurnOutbox, WakeOutbox } from './outboxes.ts';
import { PgliteQueryable } from './pglite-queryable.ts';
import { SqliteAdmissionGate } from './sqlite-admission-gate.ts';
import { StorageIdleWakes } from './storage-queues.ts';

export interface EmbeddedAgentStorageOptions {
  /**
   * Where the storage keeps its files: `zukhruf.sqlite` (conversations,
   * streams, mail, deleted chats' tombstones and the turn outbox) and `zukhruf.queue` (the PGlite
   * database of pg-boss), and `zukhruf.lock`, which the storage holds
   * until it is disposed. Created when missing. One storage at a time: a second
   * one throws `EmbeddedAgentStorageInUseError`.
   */
  directory: string;
  /** Default: `pollingIntervalSeconds: 0.5`. */
  queue?: Omit<PgBossTurnQueueOptions, 'schema'>;
}

/** Another storage, in this process or another, holds the directory. */
export class EmbeddedAgentStorageInUseError extends Error {
  override readonly name = 'EmbeddedAgentStorageInUseError';
  readonly directory: string;

  constructor(directory: string) {
    super(
      `EmbeddedAgentStorage: ${JSON.stringify(directory)} is open in another EmbeddedAgentStorage; one storage at a time may open a directory`,
    );
    this.directory = directory;
  }
}

/** The embedded storage's background queue work failed (its pg-boss, or relaying the outbox) with no caller left to take it. */
class EmbeddedStorageWarning extends Error {
  readonly code = 'DEEPAGENTS_ZUKHRUF_EMBEDDED_STORAGE_FAILED';
  readonly detail: string;

  constructor(failure: unknown, directory: string) {
    super(
      `The embedded storage's background queue work failed with no caller left to take it: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.name = 'EmbeddedStorageWarning';
    this.detail = `directory: ${directory}`;
  }
}

function emitWarning(error: unknown, directory: string): void {
  process.emitWarning(new EmbeddedStorageWarning(error, directory));
}

/** Takes the directory's lock, or throws `EmbeddedAgentStorageInUseError`. */
function lockDirectory(directory: string): FileLock {
  // Two storages on one directory would run two relays and two writers. The
  // kernel holds the lock, so a holder that dies, even by SIGKILL, frees it.
  const lock = FileLock.open(join(directory, 'zukhruf.lock'));
  if (!lock.tryLock()) {
    lock[Symbol.dispose]();
    throw new EmbeddedAgentStorageInUseError(directory);
  }
  return lock;
}

/**
 * Agent storage for one process: the context, stream and mailbox stores on
 * one SQLite connection, and the turn queue and sandbox idle wakes on
 * pg-boss over PGlite, all under one directory, which the storage owns and
 * closes.
 *
 * An admission is one SQLite `BEGIN IMMEDIATE` transaction that holds the
 * connection alone, so admissions run one at a time, for every tree. A turn
 * pushed, or a settle intent recorded, inside it becomes an outbox row of the
 * same transaction; after the commit a relay sends the row to pg-boss as a job
 * whose id is the row's, and deletes the row. `initialize` sends the rows a
 * stopped process left.
 *
 * Dispose it also when it never started: it holds the directory from its
 * constructor on.
 */
export class EmbeddedAgentStorage
  extends AgentStorage
  implements AsyncDisposable
{
  readonly store: ContextStore;
  readonly streams: StreamManager;
  readonly queue: TurnQueue;
  readonly mailboxStore: MailboxStore;
  readonly sandboxIdleWakes: WakeScheduler<SandboxIdleWake>;
  readonly deletedConversations: DeletedConversations;
  /**
   * Owned, and started by `initialize`; a host may bind it to plugins that keep
   * jobs beside the turns. A stack that uses it itself awaits `initialize` first.
   */
  readonly boss: PgBoss;
  /** The database pg-boss runs on, for the tables and transactions of such plugins. */
  readonly queueDatabase: PostgresDatabase;
  readonly #database: SqliteDatabase;
  /** Every store, on the connection itself. */
  readonly #stores: readonly { provision(): Promise<void> }[];
  readonly #turns: PgBossTurnQueue;
  readonly #idleWakes: StorageIdleWakes;
  readonly #gate: SqliteAdmissionGate;
  readonly #scope: AdmissionScope;
  readonly #relay: OutboxRelay;
  readonly #directory: string;
  readonly #resources = new AsyncDisposableStack();
  /** Concurrent callers share one start; a failed one runs again at the next call. */
  readonly #start = pMemoize(async () => {
    // Makes the tables before the first admission, whose transaction would
    // undo them, and with no other verb on the connection.
    await this.#gate.call(async () => {
      for (const store of this.#stores) await store.provision();
      this.#database.provision(OUTBOX, { rows: 'keep' });
    });
    await this.boss.start();
    await this.#turns.initialize();
    await this.#idleWakes.initialize();
    await this.#relay.drain();
  });

  /**
   * Takes the directory, opens its files and builds every part; starts nothing.
   * Throws `EmbeddedAgentStorageInUseError` while another storage holds the
   * directory.
   */
  constructor(options: EmbeddedAgentStorageOptions) {
    super();
    const { directory } = options;
    this.#directory = directory;
    mkdirSync(directory, { recursive: true });
    // Frees the directory when a later line throws.
    using opening = new DisposableStack();
    opening.use(lockDirectory(directory));
    const connection = opening.use(open(join(directory, 'zukhruf.sqlite')));

    const database = new SqliteDatabase(connection);
    const gate = new SqliteAdmissionGate(connection);
    const store = new ContextStore(database);
    const streamStore = new StreamStore(database);
    const mailboxStore = new MailboxStore(database);
    const deletedConversations = new DeletedConversationStore(database);
    const admittedMessages = new AdmittedMessageStore(database);
    const sandboxUses = new SandboxUseStore(database);
    this.#database = database;
    this.#gate = gate;
    this.#stores = [
      store,
      streamStore,
      mailboxStore,
      deletedConversations,
      admittedMessages,
      sandboxUses,
    ];

    const pglite = new PGlite(join(directory, 'zukhruf.queue'));
    // `initialize` reports a directory that does not open. With no handler
    // here, the rejection ends the process before that call.
    pglite.waitReady.catch(() => undefined);
    this.queueDatabase = new PostgresDatabase(new PgliteQueryable(pglite), {
      schema: 'public',
    });
    this.boss = new PgBoss({ db: fromPglite(pglite), backend: 'pglite' });
    // pg-boss reports its background failures here; no caller is left to take them.
    this.boss.on('error', (error) => emitWarning(error, directory));
    const turns = new PgBossTurnQueue(this.boss, {
      pollingIntervalSeconds: 0.5,
      ...options.queue,
      schema: 'pgboss',
    });
    this.#turns = turns;
    const sandboxIdleQueue = `${turns.queue}-sandbox-idle`;
    const start = () => this.initialize();
    this.#idleWakes = new StorageIdleWakes(
      this.boss,
      { queue: sandboxIdleQueue, pollingIntervalSeconds: 0.5 },
      start,
    );
    this.sandboxIdleWakes = this.#idleWakes;

    const turnOutbox = new TurnOutbox(database, turns);
    const settleOutbox = new SettleOutbox(database, this.boss);
    const wakeOutbox = new WakeOutbox(database, this.boss);
    const outboxes = [turnOutbox, settleOutbox, wakeOutbox];
    const relay = new OutboxRelay(gate, outboxes);
    this.#relay = relay;
    const queue = new OutboxTurnQueue({
      gate,
      turnOutbox,
      outboxes,
      relay,
      queue: turns,
      start,
    });
    const streams = gate.view(streamStore);
    this.store = gate.view(store);
    this.streams = new StreamManager({
      store: streams,
      changeSource: new PollingChangeSource({ reads: streams }),
    });
    this.queue = queue;
    this.mailboxStore = gate.view(mailboxStore);
    this.deletedConversations = gate.view(deletedConversations);
    this.#scope = {
      store,
      streams: streamStore,
      mailboxStore,
      queue: queue.scope(),
      settleIntents: {
        record: async (followUp, id, intent) =>
          settleOutbox.add(settleQueueName(turns.queue, followUp), id, intent),
      },
      sandboxIdleWakes: {
        schedule: async (wake) => wakeOutbox.add(sandboxIdleQueue, wake),
      },
      deletedConversations,
      admittedMessages,
      sandboxUses,
    };

    const files = opening.move();
    this.#resources.defer(() => files.dispose());
    this.#resources.defer(() =>
      pglite.waitReady.then(
        () => pglite.close(),
        () => undefined,
      ),
    );
    this.#resources.defer(() => this.boss.stop({ graceful: false }));
    this.#resources.defer(() => relay.between(async () => undefined));
  }

  /**
   * Makes the tables of every store fit and keeps their rows, starts pg-boss,
   * creates the turn queue and the sandbox idle wake queue when they are
   * missing, and sends the rows that the outbox still holds.
   *
   * Rejects, and writes nothing, on a `zukhruf.sqlite` that a release of
   * `@deepagents/agent` up to 7.125.3 made, while its ledger still names one
   * owner for every table: the README has the SQL step. Rejects with the error
   * of PGlite when `zukhruf.queue` is damaged.
   */
  override async initialize(): Promise<void> {
    await this.#start();
  }

  override async settleQueue(followUp: string): Promise<SettleQueue> {
    await this.initialize();
    const queue = new PgBossSettleQueue(
      this.boss,
      settleQueueName(this.#turns.queue, followUp),
    );
    await queue.initialize();
    return queue;
  }

  /**
   * Runs `work` in one SQLite transaction while no other admission, to any
   * tree, runs. Resolves once it has committed; the relay then pushes the
   * turns and sends the settle intents it outboxed.
   */
  override async admit<T>(
    _tree: AgentTree,
    work: (scope: AdmissionScope) => Promise<T>,
  ): Promise<T> {
    await this.initialize();
    const result = await this.#gate.admit(() => work(this.#scope));
    // A push that fails keeps its outbox row for the next drain: the next
    // admission's, the next push's, or the next start's.
    this.#relay.drain().catch((error: unknown) => {
      emitWarning(error, this.#directory);
    });
    return result;
  }

  /** Waits for the relay, stops pg-boss, closes both databases and frees the directory. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.#resources.disposeAsync();
  }
}
