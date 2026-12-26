import type { Clock } from '@zukhruf/async';
import type { PostgresDatabase } from '@zukhruf/database/postgres';
import { Modes, Mutex } from '@zukhruf/mutex';
import { PostgresStore } from '@zukhruf/mutex/postgres';
import {
  type PostgresDataSource,
  type PostgresParameter,
  quoteIdentifier,
} from '@zukhruf/sql/postgres';
import { z } from 'zod';

export type AccountProvider = 'claude' | 'codex';

export interface AccountStoreOptions {
  /** The clock of the lock's heartbeat: `globalThis` in a host, a fake clock in a test. */
  readonly clock: Clock;
}

/** A sign-in that waits for its user, readable from every process. */
export interface StoredSignIn {
  /** Identifies this attempt among the owner's sign-ins. */
  state: string;
  /** What the provider needs to finish or show the sign-in. */
  pending: unknown;
  /** The account's version when the sign-in started; the sign-in ends when it changes. */
  version: bigint;
  /** Epoch milliseconds. */
  expiresAt: number;
}

/** The owner's account while this process holds its lock. */
export interface AccountLease {
  /** Aborts when the lock is lost: another host can then refresh too. */
  signal: AbortSignal;
  /**
   * Replaces the tokens, `null` to disconnect, while the account still has the
   * `version` that the caller read with them.
   */
  write(tokens: unknown, version: bigint): Promise<boolean>;
}

const versionColumn = z
  .string()
  .regex(/^\d+$/)
  .transform((text) => BigInt(text));

const accountRows = z.array(
  z.object({ tokens: z.unknown(), version: versionColumn }),
);
const signInRows = z.array(
  z.object({
    state: z.string(),
    pending: z.unknown(),
    version: versionColumn,
    expires_at: z
      .string()
      .regex(/^\d+$/)
      .transform((text) => Number(text)),
  }),
);
const stateRows = z.array(z.object({ state: z.string() }));

/**
 * The account tables in `schema`, an identifier quoted for SQL. The name is
 * their owner in the ledger of schema-drift: a live database refuses another
 * one, so it stays.
 */
function declaration(schema: string) {
  return {
    name: '@deepagents/agent/account-store',
    statements: [
      `CREATE SCHEMA ${schema}`,
      `CREATE TABLE ${schema}.provider_accounts (
  provider TEXT NOT NULL,
  owner TEXT NOT NULL,
  tokens JSONB,
  version BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, owner)
)`,
      `CREATE TABLE ${schema}.provider_account_sign_ins (
  provider TEXT NOT NULL,
  owner TEXT NOT NULL,
  state TEXT NOT NULL,
  pending JSONB NOT NULL,
  version BIGINT NOT NULL DEFAULT 0,
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (provider, owner)
)`,
    ],
  };
}

/**
 * The accounts of `createClaudeAccounts` and `createCodexAccounts` in
 * Postgres, shared by every process on every host that reaches the database.
 * The host builds the database. Before its first statement the store makes the
 * tables in the database's schema and keeps their rows, or only checks them when
 * the database was built with `migrate: false`.
 * Every write is a compare-and-set on the account's row version: it saves only
 * while the row has the version that the writer read, and adds one. So a
 * refresh or a sign-in that outlived a disconnect cannot overwrite it. A
 * sign-in is the owner's only while the account has the version that it started
 * from. The owner's advisory lock serves two writers: the token refresh, one at
 * a time because a refresh token rotates on use, and Claude's profile write,
 * which would otherwise raise the version under a refresh, so that the refresh
 * loses its new tokens.
 */
export class AccountStore {
  readonly #database: PostgresDatabase<PostgresDataSource>;
  readonly #declaration: ReturnType<typeof declaration>;
  readonly #accounts: string;
  readonly #signIns: string;
  readonly #locks: Mutex;

  /** Runs no query. */
  constructor(
    database: PostgresDatabase<PostgresDataSource>,
    options: AccountStoreOptions,
  ) {
    const schema = quoteIdentifier(database.schema);
    this.#database = database;
    this.#declaration = declaration(schema);
    this.#accounts = `${schema}.provider_accounts`;
    this.#signIns = `${schema}.provider_account_sign_ins`;
    this.#locks = new Mutex(
      new PostgresStore(database, {
        // The mutex documentation's interval: a holder whose session ended
        // learns it within 5 s.
        heartbeatInterval: 5_000,
        clock: options.clock,
      }),
    );
  }

  /**
   * Makes the account tables fit now, for a deploy step; the store does it
   * itself before its first statement. The lock store of @zukhruf/mutex makes its own
   * sequence in the schema at the first lock.
   */
  async provision(options?: { readonly signal?: AbortSignal }): Promise<void> {
    await this.#database.provision(this.#declaration, {
      rows: 'keep',
      signal: options?.signal,
    });
  }

  async #query(sql: string, parameters: readonly PostgresParameter[]) {
    await this.provision();
    return this.#database.queryable.query(sql, parameters);
  }

  /** The stored tokens (`null` when disconnected) and the version of their last write. */
  async account(provider: AccountProvider, owner: string) {
    const rows = await this.#query(
      `SELECT tokens, version::text AS version FROM ${this.#accounts}
       WHERE provider = $1 AND owner = $2`,
      [provider, owner],
    );
    return accountRows.parse(rows).at(0) ?? { tokens: null, version: 0n };
  }

  /** Runs `task` while this process holds the owner's lock on every host. */
  exclusive<T>(
    provider: AccountProvider,
    owner: string,
    task: (lease: AccountLease) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.#locks.acquire(
      this.#lockKey(provider, owner),
      (held) => task(this.#lease(provider, owner, held.signal)),
      { signal },
    );
  }

  /** As `exclusive`, but never waits: `undefined` while another caller holds the lock. */
  async tryExclusive<T>(
    provider: AccountProvider,
    owner: string,
    task: (lease: AccountLease) => Promise<T>,
  ): Promise<T | undefined> {
    const run = await this.#locks.acquire(
      this.#lockKey(provider, owner),
      (held) => task(this.#lease(provider, owner, held.signal)),
      { mode: Modes.skipIfBusy() },
    );
    return run.acquired ? run.value : undefined;
  }

  #lockKey(provider: AccountProvider, owner: string) {
    return JSON.stringify([this.#database.schema, provider, owner]);
  }

  #lease(
    provider: AccountProvider,
    owner: string,
    signal: AbortSignal,
  ): AccountLease {
    return {
      signal,
      write: async (tokens, version) => {
        const saved = await this.#query(
          `UPDATE ${this.#accounts}
           SET tokens = $3::jsonb, version = version + 1
           WHERE provider = $1 AND owner = $2 AND version = $4::bigint
           RETURNING version`,
          [provider, owner, json(tokens), version.toString()],
        );
        return saved.length === 1;
      },
    };
  }

  /**
   * Ends the sign-in `state` and saves its tokens in one step, unless the
   * sign-in was cancelled, expired, or the account changed since it started.
   * Without the owner's lock: a sign-in starts only on cleared tokens, so a
   * refresh in flight read an older version and cannot save over this.
   */
  async finishSignIn(
    provider: AccountProvider,
    owner: string,
    state: string,
    tokens: unknown,
    now: number,
  ): Promise<boolean> {
    const saved = await this.#query(
      `WITH taken AS (
         DELETE FROM ${this.#signIns}
         WHERE provider = $1 AND owner = $2 AND state = $4 AND expires_at > $5::bigint
         RETURNING version
       )
       INSERT INTO ${this.#accounts} AS account (provider, owner, tokens, version)
       SELECT $1, $2, $3::jsonb, version + 1 FROM taken
       ON CONFLICT (provider, owner) DO UPDATE
         SET tokens = EXCLUDED.tokens, version = EXCLUDED.version
         WHERE account.version = (SELECT version FROM taken)
       RETURNING version`,
      [provider, owner, json(tokens), state, now],
    );
    return saved.length === 1;
  }

  /**
   * Clears the tokens and ends any sign-in, without the owner's lock: a refresh
   * or a sign-in in flight read an older version, so it cannot save over this.
   * It writes the row also for an owner without one, because only a write waits
   * for a first save that has not committed, and it ends the sign-in first, as
   * a save does, so that the two cannot deadlock.
   * Resolves with the state of the sign-in it ended.
   */
  async disconnect(
    provider: AccountProvider,
    owner: string,
  ): Promise<string | undefined> {
    const rows = await this.#query(
      `WITH ended AS (
         DELETE FROM ${this.#signIns}
         WHERE provider = $1 AND owner = $2
         RETURNING state
       ), cleared AS (
         INSERT INTO ${this.#accounts} AS account (provider, owner, tokens, version)
         SELECT $1, $2, NULL, 1 FROM (SELECT count(*) FROM ended) AS ended_first
         ON CONFLICT (provider, owner) DO UPDATE
           SET tokens = NULL, version = account.version + 1
       )
       SELECT state FROM ended`,
      [provider, owner],
    );
    return stateRows.parse(rows).at(0)?.state;
  }

  /** The owner's sign-in, unless the account changed since it started. */
  async signIn(
    provider: AccountProvider,
    owner: string,
  ): Promise<StoredSignIn | undefined> {
    const rows = await this.#query(
      `SELECT state, pending, version::text AS version, expires_at::text AS expires_at
       FROM ${this.#signIns} WHERE provider = $1 AND owner = $2
         AND version = COALESCE(
           (SELECT version FROM ${this.#accounts} WHERE provider = $1 AND owner = $2), 0)`,
      [provider, owner],
    );
    const row = signInRows.parse(rows).at(0);
    return (
      row && {
        state: row.state,
        pending: row.pending,
        version: row.version,
        expiresAt: row.expires_at,
      }
    );
  }

  /**
   * Starts a sign-in, unless the owner has one: that one may be newer than what
   * the caller read. One that an older version of the account left behind makes
   * room. `signIn` tells which one is the owner's, if any: the account can
   * change before this insert commits.
   */
  async beginSignIn(
    provider: AccountProvider,
    owner: string,
    signIn: StoredSignIn,
  ): Promise<void> {
    await this.#query(
      `INSERT INTO ${this.#signIns} AS sign_in (provider, owner, state, pending, version, expires_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::bigint, $6::bigint)
       ON CONFLICT (provider, owner) DO UPDATE
         SET state = EXCLUDED.state, pending = EXCLUDED.pending,
             version = EXCLUDED.version, expires_at = EXCLUDED.expires_at
         WHERE sign_in.version < EXCLUDED.version`,
      [
        provider,
        owner,
        signIn.state,
        json(signIn.pending),
        signIn.version.toString(),
        signIn.expiresAt,
      ],
    );
  }

  /** Replaces what sign-in `state` shows, while it is still the owner's sign-in. */
  async updateSignIn(
    provider: AccountProvider,
    owner: string,
    state: string,
    pending: unknown,
  ): Promise<boolean> {
    const saved = await this.#query(
      `UPDATE ${this.#signIns} SET pending = $4::jsonb
       WHERE provider = $1 AND owner = $2 AND state = $3
       RETURNING state`,
      [provider, owner, state, json(pending)],
    );
    return saved.length === 1;
  }

  /**
   * Ends sign-in `state` while it is still the owner's, or, for an owner who
   * cancels, the one that is stored now. Resolves with the state of the sign-in
   * it ended.
   */
  async takeSignIn(
    provider: AccountProvider,
    owner: string,
    state?: string,
  ): Promise<string | undefined> {
    const rows = await this.#query(
      `DELETE FROM ${this.#signIns}
       WHERE provider = $1 AND owner = $2 AND ($3::text IS NULL OR state = $3)
       RETURNING state`,
      [provider, owner, state ?? null],
    );
    return stateRows.parse(rows).at(0)?.state;
  }
}

function json(value: unknown) {
  return value === null ? null : JSON.stringify(value);
}
