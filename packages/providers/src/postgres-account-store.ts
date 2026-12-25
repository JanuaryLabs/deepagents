import { PostgresDatabase } from '@zukhruf/database/postgres';
import { Modes, Mutex } from '@zukhruf/mutex';
import { PostgresStore } from '@zukhruf/mutex/postgres';
import { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import type { Pool } from 'pg';
import { z } from 'zod';

import { PostgresStoreDatabase } from '@deepagents/context';

export type AccountProvider = 'claude' | 'codex';

export interface PostgresAccountStoreOptions {
  /** Borrowed: the host owns the pool and the store never ends it. */
  pool: Pool;
  /** PostgreSQL schema the account tables live in. Default: `public`. */
  schema?: string;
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

const accountRow = z.object({ tokens: z.unknown(), version: versionColumn });
const signInRow = z.object({
  state: z.string(),
  pending: z.unknown(),
  version: versionColumn,
  expires_at: z
    .string()
    .regex(/^\d+$/)
    .transform((text) => Number(text)),
});
const stateRow = z.object({ state: z.string() });

/** The account tables in `schema`, with the ledger of schema-drift in the same schema. */
function declaration(schema: string): PostgresDeclaration {
  return new PostgresDeclaration(
    [
      `CREATE SCHEMA "${schema}"`,
      `CREATE TABLE "${schema}".provider_accounts (
  provider TEXT NOT NULL,
  owner TEXT NOT NULL,
  tokens JSONB,
  version BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, owner)
)`,
      `CREATE TABLE "${schema}".provider_account_sign_ins (
  provider TEXT NOT NULL,
  owner TEXT NOT NULL,
  state TEXT NOT NULL,
  pending JSONB NOT NULL,
  version BIGINT NOT NULL DEFAULT 0,
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (provider, owner)
)`,
    ],
    { name: '@deepagents/agent/account-store', ledgerSchema: schema },
  );
}

/**
 * The accounts of `createClaudeAccounts` and `createCodexAccounts` in
 * Postgres, shared by every process on every host that reaches the database.
 * Every write is a compare-and-set on the account's row version: it saves only
 * while the row has the version that the writer read, and adds one. So a
 * refresh or a sign-in that outlived a disconnect cannot overwrite it. A
 * sign-in is the owner's only while the account has the version that it started
 * from. The owner's advisory lock serves two writers: the token refresh, one at
 * a time because a refresh token rotates on use, and Claude's profile write,
 * which would otherwise raise the version under a refresh, so that the refresh
 * loses its new tokens.
 */
export class PostgresAccountStore {
  readonly #database: PostgresStoreDatabase;
  readonly #locks: Mutex;

  private constructor(database: PostgresStoreDatabase, locks: Mutex) {
    this.#database = database;
    this.#locks = locks;
  }

  /** The two account tables in `schema`; `install` applies them with `rows: 'keep'`. */
  static declaration(schema = 'public'): PostgresDeclaration {
    return declaration(schema);
  }

  /**
   * Makes `schema` store the account tables, keeping their rows. The host runs
   * it before `open`, at deploy or at start, with a role that may create in the
   * schema.
   */
  static async install(options: PostgresAccountStoreOptions): Promise<void> {
    const { schema } = new PostgresStoreDatabase(options.pool, options.schema);
    const queryable = new NodePostgresQueryable(options.pool);
    await declaration(schema).apply(queryable, { rows: 'keep' });
  }

  /**
   * Opens the store. Throws `SchemaDriftError` when `install` has not made
   * the account tables; runs no DDL. The lock store of @zukhruf/mutex makes its
   * own objects in the schema at the first lock.
   */
  static async open(
    options: PostgresAccountStoreOptions,
  ): Promise<PostgresAccountStore> {
    const { pool } = options;
    const database = new PostgresStoreDatabase(pool, options.schema);
    await declaration(database.schema).check(new NodePostgresQueryable(pool));
    const locks = new PostgresStore(
      new PostgresDatabase(new NodePostgresQueryable(pool), {
        schema: database.schema,
      }),
      {
        // The mutex documentation's interval: a holder whose session ended
        // learns it within 5 s.
        heartbeatInterval: 5_000,
        clock: globalThis,
      },
    );
    return new PostgresAccountStore(database, new Mutex(locks));
  }

  get #accounts() {
    return this.#database.table('provider_accounts');
  }

  get #signIns() {
    return this.#database.table('provider_account_sign_ins');
  }

  /** The stored tokens (`null` when disconnected) and the version of their last write. */
  async account(provider: AccountProvider, owner: string) {
    const rows = await this.#database.rows(
      accountRow,
      `SELECT tokens, version::text AS version FROM ${this.#accounts}
       WHERE provider = $1 AND owner = $2`,
      [provider, owner],
    );
    return rows.at(0) ?? { tokens: null, version: 0n };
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
        const result = await this.#database.query(
          `UPDATE ${this.#accounts}
           SET tokens = $3::jsonb, version = version + 1
           WHERE provider = $1 AND owner = $2 AND version = $4::bigint`,
          [provider, owner, json(tokens), version.toString()],
        );
        return result.rowCount === 1;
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
    const result = await this.#database.query(
      `WITH taken AS (
         DELETE FROM ${this.#signIns}
         WHERE provider = $1 AND owner = $2 AND state = $4 AND expires_at > $5::bigint
         RETURNING version
       )
       INSERT INTO ${this.#accounts} AS account (provider, owner, tokens, version)
       SELECT $1, $2, $3::jsonb, version + 1 FROM taken
       ON CONFLICT (provider, owner) DO UPDATE
         SET tokens = EXCLUDED.tokens, version = EXCLUDED.version
         WHERE account.version = (SELECT version FROM taken)`,
      [provider, owner, json(tokens), state, now],
    );
    return result.rowCount === 1;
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
    const rows = await this.#database.rows(
      stateRow,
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
    return rows.at(0)?.state;
  }

  /** The owner's sign-in, unless the account changed since it started. */
  async signIn(
    provider: AccountProvider,
    owner: string,
  ): Promise<StoredSignIn | undefined> {
    const rows = await this.#database.rows(
      signInRow,
      `SELECT state, pending, version::text AS version, expires_at::text AS expires_at
       FROM ${this.#signIns} WHERE provider = $1 AND owner = $2
         AND version = COALESCE(
           (SELECT version FROM ${this.#accounts} WHERE provider = $1 AND owner = $2), 0)`,
      [provider, owner],
    );
    const row = rows.at(0);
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
    await this.#database.query(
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
    const result = await this.#database.query(
      `UPDATE ${this.#signIns} SET pending = $4::jsonb
       WHERE provider = $1 AND owner = $2 AND state = $3`,
      [provider, owner, state, json(pending)],
    );
    return result.rowCount === 1;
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
    const rows = await this.#database.rows(
      stateRow,
      `DELETE FROM ${this.#signIns}
       WHERE provider = $1 AND owner = $2 AND ($3::text IS NULL OR state = $3)
       RETURNING state`,
      [provider, owner, state ?? null],
    );
    return rows.at(0)?.state;
  }
}

function json(value: unknown) {
  return value === null ? null : JSON.stringify(value);
}
