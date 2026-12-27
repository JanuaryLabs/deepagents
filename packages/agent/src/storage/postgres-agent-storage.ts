import type { PostgresDatabase } from '@zukhruf/database/postgres';
import { isDeepStrictEqual } from 'node:util';
import pMemoize from 'p-memoize';
import type { Pool } from 'pg';
import type { PgBoss } from 'pg-boss';
import { z } from 'zod';

import {
  ContextStore,
  PostgresNotifyChangeSource,
  type StreamChangeSource,
  StreamManager,
  StreamStore,
} from '@deepagents/context';
import { DeletedConversationStore } from '@deepagents/sessions';
import { MailboxStore } from '@deepagents/team';

import { AdmittedMessageStore } from '../admitted-messages/store.ts';
import {
  PgBossSettleQueue,
  settleQueueName,
} from '../queue/pg-boss.settle-queue.ts';
import type {
  PgBossTurnQueue,
  PgBossTurnQueueOptions,
} from '../queue/pg-boss.turn-queue.ts';
import type { PgBossWakeScheduler } from '../queue/pg-boss.wake-scheduler.ts';
import { QueryableDb } from '../queue/queryable-db.ts';
import type { SettleQueue } from '../queue/settle-intent.ts';
import { SandboxUseStore } from '../sandbox-uses/store.ts';
import type { SandboxIdleWake } from '../sandbox/sandbox-idle-wake.ts';
import {
  type AdmissionScope,
  AgentStorage,
  type AgentTree,
} from './agent-storage.ts';
import { StorageIdleWakes, StorageTurnQueue } from './storage-queues.ts';

/** One PostgreSQL database: its name on one server, told apart by the cluster's system identifier. */
export interface PostgresDatabaseIdentity {
  database: string;
  systemIdentifier: string;
}

const DATABASE_IDENTITY_SQL = `SELECT current_database() AS database,
  (pg_control_system()).system_identifier::text AS "systemIdentifier"`;

const databaseIdentityRowsSchema = z.tuple([
  z.object({ database: z.string(), systemIdentifier: z.string() }),
]);

/**
 * A part of the storage reaches another PostgreSQL database than its
 * `database`. With such a `boss` one transaction cannot hold the rows and the
 * jobs; with such a `pool` the readers of a stream never wake.
 */
export class AgentStorageDatabaseMismatchError extends Error {
  override readonly name = 'AgentStorageDatabaseMismatchError';
  readonly database: PostgresDatabaseIdentity;
  /** The option that differs. */
  readonly part: 'boss' | 'pool';
  /** The database that `part` reaches. */
  readonly partDatabase: PostgresDatabaseIdentity;

  constructor(
    database: PostgresDatabaseIdentity,
    part: 'boss' | 'pool',
    partDatabase: PostgresDatabaseIdentity,
  ) {
    const named = { boss: 'PgBoss', pool: 'its pool' }[part];
    super(
      `PostgresAgentStorage needs its database and ${named} on one PostgreSQL database; its database is "${database.database}" (system ${database.systemIdentifier}) and ${named} reaches "${partDatabase.database}" (system ${partDatabase.systemIdentifier})`,
    );
    this.database = database;
    this.part = part;
    this.partDatabase = partDatabase;
  }
}

/** A part of the storage that must reach the storage's database. */
interface BorrowedPart {
  readonly part: AgentStorageDatabaseMismatchError['part'];
  readonly query: (sql: string) => Promise<{ readonly rows: unknown }>;
}

export type PostgresAgentStorageOptions = {
  /** The host's database: its schema holds the tables, and `migrate: false` makes the storage only check them. */
  readonly database: PostgresDatabase;
  /** Borrowed and started: the host stops it. `initialize` refuses one that reaches another PostgreSQL database. */
  readonly boss: PgBoss;
  readonly queue?: PgBossTurnQueueOptions;
} & (
  | {
      /**
       * The pool of `database`, borrowed for the LISTEN connection that wakes
       * stream readers; `initialize` refuses one that reaches another
       * PostgreSQL database. The start asks this pool one query, so with a pool
       * of one connection that a stream watch already holds, the start waits for
       * that connection: await `initialize()` before the first watch. The host
       * ends it after the storage is disposed.
       */
      readonly pool: Pool;
      readonly changeSource?: never;
    }
  | {
      /**
       * Wakes stream readers in place of LISTEN. Borrowed: the host closes it.
       * It must hear the database of `database`: the storage cannot check that,
       * and the readers of a source that hears another one never wake.
       */
      readonly changeSource: StreamChangeSource;
      readonly pool?: never;
    }
);

/**
 * Agent storage on one PostgreSQL database: the context, stream and mailbox
 * stores on the host's database and the turn queue and sandbox idle wakes on
 * PgBoss, which must reach the same one. Every verb of `queue` and
 * `sandboxIdleWakes` waits for the start, as `admit` does, but `bind`, which
 * needs a started storage: on a cold one `queue.bind` throws
 * `TurnQueueNotInitializedError`, and `sandboxIdleWakes.bind` checks nothing, so
 * pg-boss rejects its `schedule` when the wake queue is missing. An admission is
 * one transaction under a per-tree advisory lock, so a session that dies
 * mid-admission leaves nothing.
 *
 * Dispose it before ending the pool: it closes the change source it built.
 */
export class PostgresAgentStorage
  extends AgentStorage
  implements AsyncDisposable
{
  readonly store: ContextStore<'postgres'>;
  readonly streams: StreamManager;
  readonly queue: PgBossTurnQueue;
  readonly mailboxStore: MailboxStore<'postgres'>;
  readonly sandboxIdleWakes: PgBossWakeScheduler<SandboxIdleWake>;
  readonly deletedConversations: DeletedConversationStore<'postgres'>;
  readonly #database: PostgresDatabase;
  readonly #boss: PgBoss;
  readonly #streamStore: StreamStore<'postgres'>;
  readonly #admittedMessages: AdmittedMessageStore<'postgres'>;
  readonly #sandboxUses: SandboxUseStore<'postgres'>;
  readonly #ownedChangeSource: PostgresNotifyChangeSource | undefined;
  readonly #borrowed: readonly BorrowedPart[];
  /** Concurrent callers share one start; a failed one runs again at the next call. */
  readonly #start = pMemoize(async () => {
    await this.#assertOneDatabase();
    // Also with a host's own change source: the stream store's triggers notify
    // the readers of every other process on the schema.
    for (const store of [
      this.store,
      this.#streamStore,
      this.mailboxStore,
      this.deletedConversations,
      this.#admittedMessages,
      this.#sandboxUses,
    ])
      await store.provision();
    await this.queue.initialize();
    await this.sandboxIdleWakes.initialize();
  });

  /** Builds every part; runs no query. */
  constructor(options: PostgresAgentStorageOptions) {
    super();
    const { database, boss } = options;
    this.#database = database;
    this.#boss = boss;
    this.store = new ContextStore(database);
    this.#streamStore = new StreamStore(database);
    this.mailboxStore = new MailboxStore(database);
    this.deletedConversations = new DeletedConversationStore(database);
    this.#admittedMessages = new AdmittedMessageStore(database);
    this.#sandboxUses = new SandboxUseStore(database);
    const start = () => this.initialize();
    this.queue = new StorageTurnQueue(boss, options.queue, start);
    this.sandboxIdleWakes = new StorageIdleWakes(
      boss,
      {
        queue: `${this.queue.queue}-sandbox-idle`,
        pollingIntervalSeconds: 0.5,
      },
      start,
    );
    const borrowed: BorrowedPart[] = [
      { part: 'boss', query: (sql) => boss.getDb().executeSql(sql) },
    ];
    let changeSource: StreamChangeSource;
    if (options.changeSource === undefined) {
      const { pool } = options;
      const listening = new PostgresNotifyChangeSource(database, { pool });
      this.#ownedChangeSource = listening;
      changeSource = listening;
      borrowed.push({ part: 'pool', query: (sql) => pool.query(sql) });
    } else changeSource = options.changeSource;
    this.#borrowed = borrowed;
    this.streams = new StreamManager({
      store: this.#streamStore,
      changeSource,
    });
  }

  /**
   * Checks that the database, PgBoss and the pool reach one PostgreSQL database
   * (else `AgentStorageDatabaseMismatchError`, and nothing is made), makes the
   * tables of every store fit and keeps their rows, or only checks them
   * (`SchemaDriftError`) when the database was built with `migrate: false`, then
   * creates the turn queue and the sandbox idle wake queue when they are
   * missing.
   */
  override async initialize(): Promise<void> {
    await this.#start();
  }

  async #assertOneDatabase(): Promise<void> {
    const [ourRows, ...reached] = await Promise.all([
      this.#database.queryable.query(DATABASE_IDENTITY_SQL, []),
      ...this.#borrowed.map(async ({ part, query }) => ({
        part,
        rows: (await query(DATABASE_IDENTITY_SQL)).rows,
      })),
    ]);
    const [database] = databaseIdentityRowsSchema.parse(ourRows);
    for (const { part, rows } of reached) {
      const [partDatabase] = databaseIdentityRowsSchema.parse(rows);
      if (!isDeepStrictEqual(partDatabase, database))
        throw new AgentStorageDatabaseMismatchError(
          database,
          part,
          partDatabase,
        );
    }
  }

  override async settleQueue(followUp: string): Promise<SettleQueue> {
    await this.initialize();
    const queue = new PgBossSettleQueue(
      this.#boss,
      settleQueueName(this.queue.queue, followUp),
    );
    await queue.initialize();
    return queue;
  }

  /** Runs `work` in one transaction under the tree's advisory lock; its settle intents and idle wakes are pg-boss jobs of that transaction. */
  override async admit<T>(
    tree: AgentTree,
    work: (scope: AdmissionScope) => Promise<T>,
  ): Promise<T> {
    await this.initialize();
    return this.#database.transaction(async (transaction) => {
      await transaction.queryable.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [
          `zukhruf:agent-tree:${JSON.stringify([transaction.schema, tree.userId, tree.treeId])}`,
        ],
      );
      const db = new QueryableDb(transaction.queryable);
      return work({
        store: this.store.bind(transaction),
        streams: this.#streamStore.bind(transaction),
        mailboxStore: this.mailboxStore.bind(transaction),
        queue: this.queue.bind(db),
        settleIntents: {
          record: async (followUp, id, intent) => {
            await this.#boss.send(
              settleQueueName(this.queue.queue, followUp),
              intent,
              { id, db },
            );
          },
        },
        sandboxIdleWakes: this.sandboxIdleWakes.bind(db),
        deletedConversations: this.deletedConversations.bind(transaction),
        admittedMessages: this.#admittedMessages.bind(transaction),
        sandboxUses: this.#sandboxUses.bind(transaction),
      });
    });
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.#ownedChangeSource?.close();
  }
}
