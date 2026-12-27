import { PGlite } from '@electric-sql/pglite';
import pMemoize from 'p-memoize';
import {
  type ConstructorOptions,
  type DatabaseOptions,
  type Db,
  PgBoss,
  TestClock,
  fromPglite,
  getConstructionPlans,
} from 'pg-boss';

import {
  PgBossTurnQueue,
  type PgBossTurnQueueOptions,
} from '@deepagents/agent';

/** The schema that the template installs, and so the one of every boss and turn queue on a copy. */
const SCHEMA = 'pgboss';

/** pg-boss's options without those that this module answers: the database, its schema and its clock. */
export type PglitePgBossOptions = Omit<
  ConstructorOptions,
  keyof DatabaseOptions | 'backend' | 'clock' | '__test__enableSpies'
>;

/**
 * A PGlite that holds pg-boss's schema, and the bosses a test starts on it.
 * Disposal stops each boss and then closes the PGlite.
 */
export class PglitePgBossDatabase implements AsyncDisposable {
  readonly pglite: PGlite;
  /**
   * What the bosses reported on their `error` event, oldest first. Disposal
   * rejects while one is left, so a test that provokes an error takes it out:
   * `database.errors.splice(0)`.
   */
  readonly errors: Error[] = [];
  readonly #resources = new AsyncDisposableStack();

  constructor(pglite: PGlite) {
    this.pglite = this.#resources.adopt(pglite, (owned) => owned.close());
    // Runs after each boss has stopped and before the PGlite closes.
    this.#resources.defer(() => {
      if (this.errors.length > 0) {
        throw new AggregateError(
          this.errors,
          'pg-boss reported an error that the test did not take from database.errors',
        );
      }
    });
  }

  /** Starts a boss on this database. A second one is a second host, or the first after its restart. */
  boss(options: PglitePgBossOptions = {}): Promise<PgBoss> {
    return this.start(options);
  }

  /** The turn queue of `boss`, initialized; it polls every half second unless `options` says otherwise. */
  async turnQueue(
    boss: PgBoss,
    options: Omit<PgBossTurnQueueOptions, 'schema'> = {},
  ): Promise<PgBossTurnQueue> {
    const queue = new PgBossTurnQueue(boss, {
      pollingIntervalSeconds: 0.5,
      ...options,
      schema: SCHEMA,
    });
    await queue.initialize();
    return queue;
  }

  /** Runs `operation` in one transaction of this database. */
  readonly transaction = <T>(operation: (db: Db) => Promise<T>): Promise<T> =>
    this.pglite.transaction((tx) => operation(fromPglite(tx)));

  protected async start(
    options: Omit<
      ConstructorOptions,
      keyof DatabaseOptions | 'backend' | '__test__enableSpies'
    >,
  ): Promise<PgBoss> {
    const boss = this.#resources.adopt(
      new PgBoss({
        ...options,
        db: fromPglite(this.pglite),
        backend: 'pglite',
        schema: SCHEMA,
        // A spy records only after a test asks for it with boss.getSpy(queue).
        __test__enableSpies: true,
      }),
      (started) => started.stop({ graceful: false }),
    );
    boss.on('error', (error) => void this.errors.push(error));
    return boss.start();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.#resources.disposeAsync();
  }
}

/** A database whose bosses, and their SQL, read one clock that only the test moves. */
export class ClockedPglitePgBossDatabase extends PglitePgBossDatabase {
  readonly clock: TestClock;

  constructor(pglite: PGlite, startsAt: Date | number | string) {
    super(pglite);
    this.clock = new TestClock(startsAt);
  }

  override boss(options: PglitePgBossOptions = {}): Promise<PgBoss> {
    return this.start({ ...options, clock: this.clock });
  }

  /**
   * Moves the clock to `at`, where each idle worker polls once and takes one
   * batch, one job by default; `clock.tick(interval)` takes the next. A worker
   * polls at `at` only when its polling interval has passed since its last
   * poll, so jump to the due time once, not to just before it first.
   */
  async passTo(at: Date): Promise<void> {
    await this.clock.setTime(at);
    await this.clock.tick(0);
  }
}

/**
 * pg-boss on PGlite for the tests of one file. The first acquisition runs
 * initdb and pg-boss's migration once and dumps the result; every database is
 * a PGlite of its own that loads that dump, so no test sees another's rows,
 * clock, session or locks.
 */
export class PglitePgBoss {
  /** The dump of the migrated database, made once. */
  readonly #template = pMemoize(() => this.#build());

  async database(): Promise<PglitePgBossDatabase> {
    return new PglitePgBossDatabase(await this.#clone());
  }

  async clocked(
    startsAt: Date | number | string,
  ): Promise<ClockedPglitePgBossDatabase> {
    return new ClockedPglitePgBossDatabase(await this.#clone(), startsAt);
  }

  async #clone(): Promise<PGlite> {
    const pglite = new PGlite({ loadDataDir: await this.#template() });
    await pglite.waitReady;
    return pglite;
  }

  async #build(): Promise<Blob> {
    await using building = new AsyncDisposableStack();
    const pglite = building.adopt(new PGlite(), (seed) => seed.close());
    await pglite.exec(getConstructionPlans(SCHEMA, { backend: 'pglite' }));
    // PGlite starts with 128 MB of shared buffers, which made one live copy
    // 197 to 223 MB. The dump carries the setting, and a copy takes 86 to 94 MB.
    await pglite.exec("ALTER SYSTEM SET shared_buffers = '16MB'");
    return await pglite.dumpDataDir('none');
  }
}
