import { untilAborted } from '@zukhruf/async';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import type { PostgresQueryable } from '@zukhruf/sql/postgres';
import { waitFor } from '@zukhruf/testing/async';
import {
  Postgres,
  type PostgresDatabase as TestDatabase,
  postgresPool,
} from '@zukhruf/testing/postgres';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { inspect } from 'node:util';
import type { Pool } from 'pg';
import {
  PgBoss,
  type WorkOptions,
  type WorkWithMetadataHandler,
} from 'pg-boss';
import { z } from 'zod';

import {
  AgentRuntime,
  type AgentStorage,
  EmbeddedAgentStorage,
  PostgresAgentStorage,
  defineAgent,
  defineStack,
} from '@deepagents/agent';
import {
  ScheduledTasks,
  schedules,
  schedulesCapabilities,
} from '@deepagents/agent/schedules';

import { buildSandbox } from '../../testing/build-sandbox.fixture.ts';
import { deliveredLater } from '../../testing/delivered-later.fixture.ts';
import { textResult } from '../../testing/stream-results.fixture.ts';

const testPostgres = new Postgres({ environment: process.env });

/** Each object of Scheduled Tasks with its checksum in the ledger that the published 7.132.0 wrote: with another checksum, the start of a live host rebuilds the object. */
const PUBLISHED_CHECKSUMS = {
  'public.zukhruf_publish_schedule_change':
    '569595adf230036082173064c33240dd0b3d44583158690fe5429f75ee2606e9',
  'public.zukhruf_scheduled_runs_manual':
    'ce97b390f989f1fe16226c20035e94f9ec5b344451f908e441be6a01b68a8172',
  'public.zukhruf_scheduled_runs_occurrence':
    '382f1eb7deb33c0f1950fe4cff9a4254e4dce9b4c4b4fbb2adecdbfe778e2739',
  'public.zukhruf_scheduled_runs_pending_review':
    '408d49db7f7219fa8b754f4d417e6eaa921a6c64116611f71f9dae865f8e11b0',
  'public.zukhruf_scheduled_runs_task':
    'a3f0477881fba2e8fcfdb15a2c064074765041bbe371a128ba6e088bef59c962',
  'public.zukhruf_scheduled_tasks_owner':
    'fbc35f3077e64be497886b98dad0a59414329d01946923d77bd5e5d2e74d8bb8',
  'public.zukhruf_scheduled_runs':
    '04ad66215b07ba19ee0808a6d52b464a183fba2f46f60d5eef78f62ec4fa4adc',
  'public.zukhruf_scheduled_tasks':
    '6ca71238e87984e9114df70f1590b28eeb2057ea0998fac0fdbee29b8bcbb5df',
  'public.zukhruf_scheduled_runs.zukhruf_scheduled_runs_changed':
    '9f27377f5d9a3a8e7996480f129d5bd4b17b05b9f55214a6b896635404f524de',
  'public.zukhruf_scheduled_tasks.zukhruf_scheduled_tasks_changed':
    'f9149a45880d622b8bfef9aaac6c2552a4a9f46911c539f852e4bb5c47a4e15d',
};

const FAST_POLLING = {
  batchSize: 3,
  pollingIntervalSeconds: 0.5,
  notifyPollingIntervalSeconds: 0.5,
} as const;

interface TestExecutionConfig {
  destination: string;
}

const testExecutionConfigSchema = z.object({
  destination: z.string(),
}) satisfies z.ZodType<TestExecutionConfig>;

type ExecutionState =
  | {
      status: 'queued' | 'running';
      startedAt: number | null;
    }
  | {
      status: 'completed' | 'failed' | 'cancelled';
      startedAt: number | null;
      finishedAt: number;
      error: string | null;
      title: string | null;
      summary: string | null;
    };

class TestExecutor {
  readonly executions = new Map<
    string,
    { id: string; runId: string; state: ExecutionState }
  >();
  readonly launches: Array<{
    runId: string;
    taskId: string;
    ownerId: string;
    trigger: 'scheduled' | 'manual';
    occurrenceAt: number;
    prompt: string;
    executionConfig: TestExecutionConfig;
  }> = [];
  beforeLaunch: (() => Promise<void>) | undefined;
  afterLaunch: (() => void) | undefined;

  async launch(input: {
    runId: string;
    taskId: string;
    ownerId: string;
    trigger: 'scheduled' | 'manual';
    occurrenceAt: number;
    prompt: string;
    executionConfig: TestExecutionConfig;
  }): Promise<{ executionId: string }> {
    this.launches.push(input);
    await this.beforeLaunch?.();
    let execution = this.executions
      .values()
      .find(({ runId }) => runId === input.runId);
    if (!execution) {
      execution = {
        id: `execution-${this.executions.size + 1}`,
        runId: input.runId,
        state: { status: 'running', startedAt: Date.UTC(2026, 0, 1) },
      };
      this.executions.set(execution.id, execution);
    }
    this.afterLaunch?.();
    return { executionId: execution.id };
  }

  async inspect(input: {
    runId: string;
    ownerId: string;
    executionId: string;
    executionConfig: TestExecutionConfig;
  }): Promise<ExecutionState> {
    const execution = this.executions.get(input.executionId);
    if (!execution) throw new Error(`missing execution ${input.executionId}`);
    return execution.state;
  }

  async cancel(input: {
    runId: string;
    ownerId: string;
    executionId: string;
    executionConfig: TestExecutionConfig;
  }): Promise<void> {
    const execution = this.executions.get(input.executionId);
    if (!execution || isTerminal(execution.state.status)) return;
    execution.state = {
      status: 'cancelled',
      startedAt: execution.state.startedAt,
      finishedAt: Date.UTC(2026, 0, 1, 0, 5),
      error: null,
      title: null,
      summary: null,
    };
  }

  finish(executionId: string, status: 'completed' | 'failed'): void {
    const execution = this.executions.get(executionId);
    if (!execution) throw new Error(`missing execution ${executionId}`);
    execution.state = {
      status,
      startedAt: execution.state.startedAt,
      finishedAt: Date.UTC(2026, 0, 1, 0, 5),
      error: status === 'failed' ? 'execution failed' : null,
      title: 'Finished work',
      summary: 'The external execution finished.',
    };
  }
}

/** A storage that nobody initialized, with the PgBoss and the database that a stack binds Scheduled Tasks to. */
interface Host extends AsyncDisposable {
  storage: AgentStorage;
  boss: PgBoss;
  database: PostgresDatabase;
}

async function embeddedHost(): Promise<Host> {
  await using resources = new AsyncDisposableStack();
  const directory = resources.use(
    await new TemporaryFiles().directory('scheduled-tasks-'),
  );
  const storage = resources.use(
    new EmbeddedAgentStorage({ directory: directory.path }),
  );
  const owned = resources.move();
  return {
    storage,
    boss: storage.boss,
    database: storage.queueDatabase,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

async function postgresHost(): Promise<Host> {
  await using resources = new AsyncDisposableStack();
  const server = resources.use(await testPostgres.database());
  const boss = await startedBoss(resources, server.connectionString);
  const pool = server.pool();
  const database = publicDatabase(pool);
  const storage = resources.use(
    new PostgresAgentStorage({
      database,
      pool,
      boss,
      queue: { pollingIntervalSeconds: 0.5 },
    }),
  );
  const owned = resources.move();
  return {
    storage,
    boss,
    database,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

const hosts = [
  { name: 'embedded', makeHost: embeddedHost },
  { name: 'postgres', makeHost: postgresHost },
];

async function startedBoss(
  resources: AsyncDisposableStack,
  connectionString: string,
): Promise<PgBoss> {
  const boss = new PgBoss({ connectionString, schedule: false });
  boss.on('error', () => {});
  await boss.start();
  resources.defer(() => boss.stop({ graceful: false }));
  return boss;
}

/** The database of Scheduled Tasks on `pool`, as a host builds it. */
function publicDatabase(
  pool: Pool,
  options: { migrate?: boolean } = {},
): PostgresDatabase {
  return new PostgresDatabase(new NodePostgresQueryable(pool), {
    schema: 'public',
    ...options,
  });
}

/** `database`, whose transactions run `beforeCommit` after their work: its rejection rolls them back. */
function interrupted(
  { queryable, schema }: PostgresDatabase,
  beforeCommit: () => Promise<void>,
): PostgresDatabase {
  const port: PostgresQueryable = {
    query: (sql, parameters, options) =>
      queryable.query(sql, parameters, options),
    transaction: (work, options) =>
      queryable.transaction(async (transaction) => {
        const result = await work(transaction);
        await beforeCommit();
        return result;
      }, options),
  };
  return new PostgresDatabase(port, { schema });
}

interface Harness extends AsyncDisposable {
  boss: PgBoss;
  database: PostgresDatabase;
  executor: TestExecutor;
  /** A test sets `beforeCommit` to fail a transaction of `scheduled` after its work. */
  faults: { beforeCommit: () => Promise<void> };
  queue: string;
  scheduled: ScheduledTasks<TestExecutionConfig>;
}

async function harness(
  makeHost: () => Promise<Host> = embeddedHost,
): Promise<Harness> {
  await using resources = new AsyncDisposableStack();
  const { storage, boss, database } = resources.use(await makeHost());
  // Starts the pg-boss of an embedded storage.
  await storage.initialize();
  const executor = new TestExecutor();
  const faults = { beforeCommit: async () => {} };
  const queue = `scheduled-tasks-${randomUUID()}`;
  const scheduled = new ScheduledTasks({
    executionConfigSchema: testExecutionConfigSchema,
    boss,
    database: interrupted(database, () => faults.beforeCommit()),
    queue,
    reconciliationIntervalMs: 50,
    executor,
  });
  await scheduled.initialize();
  const owned = resources.move();
  return {
    boss,
    database,
    executor,
    faults,
    queue,
    scheduled,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

/** The rows of the ledger, and the file of each table and index of Scheduled Tasks: what a start that writes would change. */
async function tableState({ queryable }: PostgresDatabase) {
  return {
    ledger: await queryable.query(
      `SELECT kind, name, checksum, owner, applied_at
         FROM public.zukhruf_schema_drift
        WHERE owner = '@deepagents/agent/scheduled-tasks' ORDER BY kind, name`,
      [],
    ),
    files: await queryable.query(
      `SELECT relname, relfilenode FROM pg_class
        WHERE relname LIKE 'zukhruf_scheduled_%' ORDER BY relname`,
      [],
    ),
  };
}

const dailyReport = {
  idempotencyKey: 'daily-report',
  name: 'Daily report',
  prompt: 'Prepare the report',
  recurrence: '0 8 * * *',
  timezone: 'UTC',
  executionConfig: { destination: 'reports' },
};

void test.each(hosts, ({ name, makeHost }) =>
  test(`${name}: a runtime whose stack only builds the storage and binds its PgBoss and its database, on an empty database, makes a schedule and runs it when it is due`, async (t) => {
    await using resources = new AsyncDisposableStack();
    const { storage, boss, database } = resources.use(await makeHost());
    const scheduled = schedules({
      queue: `scheduled-runtime-${randomUUID()}`,
      reconciliationIntervalMs: 50,
      workerOptions: { pollingIntervalSeconds: 0.5 },
    });
    const runtime = resources.use(
      await new AgentRuntime(
        defineAgent({
          name: 'root',
          instructions: [],
          model: new MockLanguageModelV4({
            doStream: async () => textResult('The report is ready.'),
          }),
          sandbox: buildSandbox(),
          plugins: [scheduled],
        }),
      ).initialize(
        defineStack(async () => ({
          storage,
          clock: globalThis,
          bindings: [
            schedulesCapabilities.boss.bind(boss),
            schedulesCapabilities.database.bind(database),
          ],
        })),
      ),
    );
    resources.use(await runtime.work());
    const control = runtime.plugin(scheduled);

    const task = await control.create('owner-1', {
      ...dailyReport,
      recurrence: futureRecurrence(3_000, 'FREQ=DAILY;COUNT=1'),
      executionConfig: {},
    });

    await waitFor(
      async () =>
        assert.deepEqual(
          (await control.listRuns('owner-1', task.id)).map(
            ({ trigger, status, error, summary }) => ({
              trigger,
              status,
              error,
              summary,
            }),
          ),
          [
            {
              trigger: 'scheduled',
              status: 'completed',
              error: null,
              summary: null,
            },
          ],
        ),
      { signal: t.signal, interval: 50 },
    );
    assert.equal((await control.get('owner-1', task.id)).status, 'completed');
  }),
);

test('a database with another schema than public is refused when Scheduled Tasks is built, and is not reached', async () => {
  const unreachable = async (): Promise<never> => {
    throw new Error('the constructor reached the database');
  };
  const database = new PostgresDatabase(
    { query: unreachable, transaction: unreachable },
    { schema: 'agents' },
  );

  assert.throws(
    () =>
      new ScheduledTasks({
        executionConfigSchema: testExecutionConfigSchema,
        boss: new PgBoss('postgres://never-started'),
        database,
        queue: 'scheduled-tasks',
        reconciliationIntervalMs: 50,
        executor: new TestExecutor(),
      }),
    {
      name: 'RangeError',
      message:
        'Scheduled Tasks database must have the schema "public", not "agents"',
    },
  );
});

test('Run now launches one generic execution without moving the recurrence cursor', async (t) => {
  await using h = await harness();
  const { executor, scheduled } = h;
  await using _worker = await scheduled.work(FAST_POLLING);
  const task = await scheduled.create('owner-1', {
    idempotencyKey: 'daily-report',
    name: 'Daily report',
    prompt: 'Prepare the report',
    recurrence: futureRecurrence(60_000, 'FREQ=DAILY;COUNT=2'),
    timezone: 'UTC',
    executionConfig: { destination: 'reports' },
  });

  const run = await scheduled.runNow('owner-1', task.id, 'manual-1');
  await waitForRun(t, scheduled, 'owner-1', run.id, 'running');

  assert.equal(
    (await scheduled.get('owner-1', task.id)).nextRunAt,
    task.nextRunAt,
  );
  assert.deepEqual(executor.launches[0], {
    runId: run.id,
    taskId: task.id,
    ownerId: 'owner-1',
    trigger: 'manual',
    occurrenceAt: run.occurrenceAt,
    prompt: 'Prepare the report',
    executionConfig: { destination: 'reports' },
  });
  const executionId = executor.launches.length
    ? [...executor.executions.keys()][0]
    : '';
  executor.finish(executionId, 'completed');
  const completed = await waitForRun(
    t,
    scheduled,
    'owner-1',
    run.id,
    'completed',
  );
  assert.equal(completed.reviewStatus, 'pending_review');
  assert.equal(completed.title, 'Finished work');
  assert.equal(completed.summary, 'The external execution finished.');
});

test('missed occurrences collapse into one catch-up while later runs may overlap', async (t) => {
  await using h = await harness();
  const { executor, scheduled } = h;
  const catchUp = await scheduled.create('owner-1', {
    idempotencyKey: 'catch-up',
    name: 'Catch up',
    prompt: 'Catch up once',
    recurrence: futureRecurrence(600, 'FREQ=SECONDLY;COUNT=3'),
    timezone: 'UTC',
    executionConfig: { destination: 'catch-up' },
  });
  // Past every occurrence, with no worker to take one.
  await deliveredLater(h.boss, 3, t.signal);
  await using _worker = await scheduled.work(FAST_POLLING);
  await waitFor(
    async () =>
      assert.equal((await scheduled.listRuns('owner-1', catchUp.id)).length, 1),
    { signal: t.signal, interval: 20 },
  );
  assert.equal(
    (await scheduled.get('owner-1', catchUp.id)).status,
    'completed',
  );

  // Unbounded, so a late wake that collapses occurrences still leaves a next one.
  const overlap = await scheduled.create('owner-1', {
    idempotencyKey: 'overlap',
    name: 'Overlap',
    prompt: 'Run independently',
    recurrence: futureRecurrence(1_500, 'FREQ=SECONDLY'),
    timezone: 'UTC',
    executionConfig: { destination: 'overlap' },
  });
  await waitFor(
    async () =>
      assert.ok((await scheduled.listRuns('owner-1', overlap.id)).length >= 2),
    { signal: t.signal, interval: 20 },
  );
  await scheduled.pause('owner-1', overlap.id);
  await waitFor(
    async () =>
      assert.equal(
        (await scheduled.listRuns('owner-1', overlap.id)).every(
          ({ status }) => status === 'running',
        ),
        true,
      ),
    { signal: t.signal, interval: 20 },
  );
  const runs = await scheduled.listRuns('owner-1', overlap.id);
  assert.equal(executor.executions.size, 1 + runs.length);
  const later = runs[0];
  const earlier = runs.at(-1);
  assert.ok(earlier);
  const externalExecutionId = earlier.externalExecutionId ?? '';
  assert.notEqual(externalExecutionId, '');
  executor.finish(externalExecutionId, 'failed');
  await waitForRun(t, scheduled, 'owner-1', earlier.id, 'failed');
  assert.equal((await scheduled.getRun('owner-1', later.id)).status, 'running');
});

test('duplicate delivery of one occurrence creates one run and one successor', async (t) => {
  await using h = await harness();
  const { boss, executor, queue, scheduled } = h;
  const task = await scheduled.create('owner-1', {
    idempotencyKey: 'duplicate-occurrence',
    name: 'Duplicate occurrence',
    prompt: 'Run once',
    recurrence: futureRecurrence(2_000, 'FREQ=DAILY;COUNT=2'),
    timezone: 'UTC',
    executionConfig: { destination: 'duplicate' },
  });
  const originalWork = boss.work.bind(boss);
  let duplicated = false;
  // Mirrors the call ScheduledTasks.work makes: metadata jobs, one handler.
  const redeliverOnce = t.mock.method(
    boss,
    'work',
    (
      name: string,
      options: WorkOptions & { includeMetadata: true },
      handler: WorkWithMetadataHandler<unknown>,
    ) =>
      originalWork(name, options, async (jobs) => {
        await handler(jobs);
        if (!duplicated) {
          duplicated = true;
          await handler(jobs);
        }
      }),
  );
  await using _worker = await scheduled.work(FAST_POLLING);
  redeliverOnce.mock.restore();

  await waitFor(
    async () => {
      const runs = await scheduled.listRuns('owner-1', task.id);
      assert.equal(runs.length, 1);
      assert.equal(runs[0]?.status, 'running');
    },
    { signal: t.signal, interval: 20 },
  );
  assert.equal(duplicated, true);
  assert.equal(executor.launches.length, 1);
  const claimableOccurrences = (
    await boss.findJobs<{ kind: string }>(queue)
  ).filter(
    ({ data, state }) =>
      data.kind === 'occurrence' &&
      state !== 'completed' &&
      state !== 'cancelled' &&
      state !== 'failed',
  );
  assert.equal(claimableOccurrences.length, 1);
});

test('management changes future work while archive preserves independently reviewable runs', async (t) => {
  await using h = await harness();
  const { executor, scheduled } = h;
  await using _worker = await scheduled.work(FAST_POLLING);
  const task = await scheduled.create('owner-1', {
    idempotencyKey: 'managed',
    name: 'Managed',
    prompt: 'Original prompt',
    recurrence: futureRecurrence(60_000, 'FREQ=DAILY;COUNT=2'),
    timezone: 'UTC',
    executionConfig: { destination: 'old' },
  });
  assert.equal((await scheduled.pause('owner-1', task.id)).status, 'paused');
  const edited = await scheduled.update('owner-1', task.id, {
    prompt: 'Edited prompt',
    executionConfig: { destination: 'new' },
  });
  assert.equal(edited.nextRunAt, null);
  const resumed = await scheduled.resume('owner-1', task.id);
  assert.equal(resumed.status, 'active');

  const run = await scheduled.runNow('owner-1', task.id, 'managed-now');
  await waitForRun(t, scheduled, 'owner-1', run.id, 'running');
  const executionId = [...executor.executions.keys()][0];
  assert.equal(
    (await scheduled.archive('owner-1', task.id)).status,
    'archived',
  );
  assert.equal(executor.executions.get(executionId)?.state.status, 'running');
  executor.finish(executionId, 'completed');
  await waitForRun(t, scheduled, 'owner-1', run.id, 'completed');
  assert.equal(
    (await scheduled.markReviewed('owner-1', run.id)).reviewStatus,
    'reviewed',
  );
  assert.equal(
    (await scheduled.archiveRun('owner-1', run.id)).reviewStatus,
    'archived',
  );
  assert.equal((await scheduled.listRuns('owner-1', task.id)).length, 1);
  assert.equal(
    (await scheduled.getRun('owner-1', run.id)).prompt,
    'Edited prompt',
  );
  assert.deepEqual(
    (await scheduled.getRun('owner-1', run.id)).executionConfig,
    {
      destination: 'new',
    },
  );

  await scheduled.purge('owner-1', task.id);
  await assert.rejects(() => scheduled.get('owner-1', task.id), /not found/);
  assert.equal(executor.executions.has(executionId), true);
});

test('schedule validation and every operation preserve owner isolation', async () => {
  await using h = await harness();
  const { scheduled } = h;
  const input = {
    idempotencyKey: 'private',
    name: 'Private',
    prompt: 'Owner-only work',
    recurrence: futureRecurrence(60_000, 'FREQ=DAILY;COUNT=2'),
    timezone: 'UTC',
    executionConfig: { destination: 'private' },
  };
  const task = await scheduled.create('owner-1', input);

  assert.deepEqual(await scheduled.list('owner-2'), []);
  await assert.rejects(() => scheduled.get('owner-2', task.id), /not found/);
  await assert.rejects(() => scheduled.pause('owner-2', task.id), /not found/);
  await assert.rejects(
    () => scheduled.runNow('owner-2', task.id, 'foreign-run'),
    /not found/,
  );
  await assert.rejects(
    () => scheduled.create('owner-1', { ...input, timezone: 'Not/A_Zone' }),
    /timezone/,
  );
  await assert.rejects(
    () =>
      scheduled.create('owner-1', {
        ...input,
        idempotencyKey: 'past',
        recurrence: 'DTSTART:20200101T000000Z\nRRULE:FREQ=DAILY;COUNT=1',
      }),
    /no future occurrence/,
  );
});

test('cancelling during launch cancels the external execution instead of orphaning it', async (t) => {
  await using h = await harness();
  const { executor, scheduled } = h;
  const started: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  executor.beforeLaunch = async () => {
    started.resolve();
    await release.promise;
  };
  await using _worker = await scheduled.work(FAST_POLLING);
  const task = await scheduled.create('owner-1', {
    idempotencyKey: 'cancel-race',
    name: 'Cancel race',
    prompt: 'Wait during launch',
    recurrence: futureRecurrence(60_000, 'FREQ=DAILY;COUNT=2'),
    timezone: 'UTC',
    executionConfig: { destination: 'cancel' },
  });
  const run = await scheduled.runNow('owner-1', task.id, 'cancel-now');
  await started.promise;

  assert.equal(
    (await scheduled.cancelRun('owner-1', run.id)).status,
    'cancelled',
  );
  release.resolve();
  await waitFor(
    () =>
      assert.equal(
        [...executor.executions.values()][0]?.state.status,
        'cancelled',
      ),
    { signal: t.signal, interval: 20 },
  );
  assert.equal((await scheduled.getRun('owner-1', run.id)).status, 'cancelled');
});

test('a crash after idempotent launch retries the same run and external execution', async (t) => {
  await using h = await harness();
  const { executor, faults, scheduled } = h;
  let failAfterLaunch = false;
  let firstLaunch = true;
  executor.afterLaunch = () => {
    if (!firstLaunch) return;
    firstLaunch = false;
    failAfterLaunch = true;
  };
  faults.beforeCommit = async () => {
    if (!failAfterLaunch) return;
    failAfterLaunch = false;
    throw new Error('simulated crash before execution binding');
  };
  await using _worker = await scheduled.work(FAST_POLLING);
  const task = await scheduled.create('owner-1', {
    idempotencyKey: 'launch-crash',
    name: 'Launch crash',
    prompt: 'Launch idempotently',
    recurrence: futureRecurrence(60_000, 'FREQ=DAILY;COUNT=2'),
    timezone: 'UTC',
    executionConfig: { destination: 'crash' },
  });
  const run = await scheduled.runNow('owner-1', task.id, 'launch-once');
  await waitForRun(t, scheduled, 'owner-1', run.id, 'running');

  assert.equal(executor.launches.length, 2);
  assert.equal(executor.executions.size, 1);
  assert.equal(executor.launches[0]?.runId, executor.launches[1]?.runId);
});

void test.each(hosts, ({ name, makeHost }) =>
  test(`${name}: a schedule and its pg-boss wake commit together: a creation that fails before its commit leaves neither, and the next one leaves one of each`, async () => {
    await using h = await harness(makeHost);
    const { boss, faults, queue, scheduled } = h;
    faults.beforeCommit = async () => {
      throw new Error('rollback create');
    };

    await assert.rejects(
      scheduled.create('owner-1', dailyReport),
      /rollback create/,
    );
    const afterFailure = {
      schedules: await scheduled.list('owner-1'),
      jobs: await boss.findJobs(queue),
    };
    faults.beforeCommit = async () => {};
    const task = await scheduled.create('owner-1', dailyReport);

    assert.deepEqual(afterFailure, { schedules: [], jobs: [] });
    assert.deepEqual(
      {
        schedules: await scheduled.list('owner-1'),
        jobs: (await boss.findJobs(queue)).map(({ data }) => data),
      },
      {
        schedules: [task],
        jobs: [
          {
            kind: 'occurrence',
            ownerId: 'owner-1',
            taskId: task.id,
            occurrenceAt: task.nextRunAt,
            generation: 1,
          },
        ],
      },
    );
  }),
);

/** Scheduled Tasks of another process on the harness's queue: its database knows of no earlier start. */
function secondProcess(
  { boss, database, executor, queue }: Harness,
  options: { migrate?: boolean } = {},
): ScheduledTasks<TestExecutionConfig> {
  return new ScheduledTasks({
    executionConfigSchema: testExecutionConfigSchema,
    boss,
    database: new PostgresDatabase(database.queryable, {
      schema: 'public',
      ...options,
    }),
    queue,
    reconciliationIntervalMs: 50,
    executor,
  });
}

test('a second start keeps the triggers that publish schedule changes', async (t) => {
  await using h = await harness();
  const scheduled = secondProcess(h);
  await scheduled.initialize();
  const ac = new AbortController();
  const changes = (await scheduled.subscribeChanges('owner-1', ac.signal))[
    Symbol.asyncIterator
  ]();
  try {
    const next = changes.next();
    const task = await scheduled.create('owner-1', dailyReport);

    assert.deepEqual(await untilAborted(next, t.signal), {
      value: { type: 'change', resource: 'schedule-task', id: task.id },
      done: false,
    });
  } finally {
    ac.abort();
    await changes.return?.();
  }
});

void test.each(hosts, ({ name, makeHost }) =>
  test(`${name}: the tables have the checksums of the published 7.132.0, and a second start writes nothing and keeps the rows`, async () => {
    await using h = await harness(makeHost);
    const task = await h.scheduled.create('owner-1', dailyReport);
    const before = await tableState(h.database);
    const restarted = secondProcess(h);

    await restarted.initialize();

    assert.deepEqual(
      Object.fromEntries(
        before.ledger.map((row) => [row['name'], row['checksum']]),
      ),
      PUBLISHED_CHECKSUMS,
    );
    assert.deepEqual(await tableState(h.database), before);
    assert.deepEqual(await restarted.list('owner-1'), [task]);
  }),
);

test('a start on a database with migrate: false refuses a schedule change trigger that was dropped and does not make it, and a start that may migrate makes it again and keeps the schedules', async () => {
  await using h = await harness();
  const task = await h.scheduled.create('owner-1', dailyReport);
  const triggers = async () =>
    (
      await h.database.queryable.query(
        `SELECT tgname FROM pg_trigger
          WHERE tgrelid = 'public.zukhruf_scheduled_tasks'::regclass
            AND NOT tgisinternal`,
        [],
      )
    ).map((row) => row['tgname']);
  await h.database.queryable.query(
    'DROP TRIGGER zukhruf_scheduled_tasks_changed ON public.zukhruf_scheduled_tasks',
    [],
  );
  const checking = secondProcess(h, { migrate: false });
  const migrating = secondProcess(h);

  const failure = await checking.initialize().catch((error: unknown) => error);
  const afterCheck = await triggers();
  await migrating.initialize();

  assert.ok(failure instanceof SchemaDriftError, inspect(failure));
  assert.deepEqual(
    {
      objects: failure.objects,
      afterCheck,
      afterMigration: await triggers(),
      schedules: await migrating.list('owner-1'),
    },
    {
      objects: [
        {
          name: 'public.zukhruf_scheduled_tasks.zukhruf_scheduled_tasks_changed',
          kind: 'trigger',
          drift: 'missing',
        },
      ],
      afterCheck: [],
      afterMigration: ['zukhruf_scheduled_tasks_changed'],
      schedules: [task],
    },
  );
  // The start that failed is not kept: the next call checks again.
  await checking.initialize();
});

/** What each method of Scheduled Tasks gives on an empty database. */
const firstCalls: {
  method: string;
  call: (scheduled: ScheduledTasks<TestExecutionConfig>) => Promise<unknown>;
  outcome: unknown;
}[] = [
  {
    method: 'create',
    call: async (scheduled) =>
      (await scheduled.create('owner-1', dailyReport)).status,
    outcome: 'active',
  },
  {
    method: 'list',
    call: (scheduled) => scheduled.list('owner-1'),
    outcome: [],
  },
  {
    method: 'listRuns',
    call: (scheduled) => scheduled.listRuns('owner-1', randomUUID()),
    outcome: [],
  },
  {
    method: 'listPendingReview',
    call: (scheduled) => scheduled.listPendingReview('owner-1'),
    outcome: [],
  },
  {
    method: 'get',
    call: (scheduled) => scheduled.get('owner-1', randomUUID()),
    outcome: 'ScheduledTasksError',
  },
  {
    method: 'getRun',
    call: (scheduled) => scheduled.getRun('owner-1', randomUUID()),
    outcome: 'ScheduledTasksError',
  },
  {
    method: 'cancelRun',
    call: (scheduled) => scheduled.cancelRun('owner-1', randomUUID()),
    outcome: 'ScheduledTasksError',
  },
  {
    method: 'work',
    call: async (scheduled) => {
      await using _worker = await scheduled.work(FAST_POLLING);
      return 'worked';
    },
    outcome: 'worked',
  },
  {
    method: 'subscribeChanges',
    call: async (scheduled) => {
      const ac = new AbortController();
      const changes = (await scheduled.subscribeChanges('owner-1', ac.signal))[
        Symbol.asyncIterator
      ]();
      const next = changes.next();
      ac.abort();
      return next.catch((error: unknown) =>
        Error.isError(error) ? error.name : error,
      );
    },
    outcome: 'AbortError',
  },
];

void test.each(firstCalls, ({ method, call, outcome }) =>
  test(`${method}() as the first call of Scheduled Tasks that nobody initialized, on an empty database, starts it`, async () => {
    await using resources = new AsyncDisposableStack();
    const server = resources.use(await testPostgres.database());
    const boss = await startedBoss(resources, server.connectionString);
    const pool = server.pool();
    const queue = 'scheduled-first-call';
    const scheduled = new ScheduledTasks({
      executionConfigSchema: testExecutionConfigSchema,
      boss,
      database: publicDatabase(pool),
      queue,
      reconciliationIntervalMs: 50,
      executor: new TestExecutor(),
    });

    const result = await call(scheduled).catch((error: unknown) =>
      Error.isError(error) ? error.name : error,
    );

    // The start makes the queue last, after the tables.
    assert.deepEqual(
      { result, queue: (await boss.getQueue(queue))?.name },
      { result: outcome, queue },
    );
  }),
);

test('first calls at once of Scheduled Tasks that nobody initialized share one start, which asks for the queue once', async (t) => {
  await using h = await harness();
  const scheduled = secondProcess(h);
  const reads = t.mock.method(h.boss, 'getQueue');

  const results = await Promise.all([
    scheduled.list('owner-1'),
    scheduled.listPendingReview('owner-1'),
    scheduled.listRuns('owner-1', randomUUID()),
  ]);

  assert.deepEqual(
    { results, reads: reads.mock.calls.map((call) => call.arguments) },
    { results: [[], [], []], reads: [[h.queue]] },
  );
});

test('the first start makes the queue with the queueOptions of the host', async () => {
  await using resources = new AsyncDisposableStack();
  const { storage, boss, database } = resources.use(await embeddedHost());
  await storage.initialize();
  const queue = 'scheduled-queue-options';
  const scheduled = new ScheduledTasks({
    executionConfigSchema: testExecutionConfigSchema,
    boss,
    database,
    queue,
    queueOptions: { retryLimit: 5 },
    reconciliationIntervalMs: 50,
    executor: new TestExecutor(),
  });

  await scheduled.initialize();

  assert.equal((await boss.getQueue(queue))?.retryLimit, 5);
});

/** The connection string of a new role of `server` that has only what `grants` gives it. */
async function roleWith(
  resources: AsyncDisposableStack,
  server: TestDatabase,
  grants: (role: string) => string,
): Promise<string> {
  const admin = server.pool();
  const role = `role_${randomUUID().replaceAll('-', '_')}`;
  await admin.query(
    `CREATE ROLE "${role}" LOGIN PASSWORD 'role'; ${grants(`"${role}"`)}`,
  );
  resources.defer(async () => {
    await admin.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}";`);
  });
  const url = new URL(server.connectionString);
  url.username = role;
  url.password = 'role';
  return url.toString();
}

test('a worker whose role may not insert into the queue table of pg-boss starts Scheduled Tasks on the tables and the queue that a deploy step made, and makes a schedule with its wake', async () => {
  await using resources = new AsyncDisposableStack();
  const server = resources.use(await testPostgres.database());
  const deployBoss = await startedBoss(resources, server.connectionString);
  const queue = 'scheduled-deployed';
  const options = {
    executionConfigSchema: testExecutionConfigSchema,
    queue,
    reconciliationIntervalMs: 50,
    executor: new TestExecutor(),
  };
  await new ScheduledTasks({
    ...options,
    boss: deployBoss,
    database: publicDatabase(server.pool()),
  }).initialize();
  const connectionString = await roleWith(
    resources,
    server,
    (role) => `
      GRANT USAGE ON SCHEMA public, pgboss TO ${role};
      GRANT SELECT, INSERT, UPDATE, DELETE
        ON ALL TABLES IN SCHEMA public, pgboss TO ${role};
      REVOKE INSERT ON pgboss.queue FROM ${role};`,
  );
  const { pool } = resources.use(postgresPool({ connectionString, max: 1 }));
  const boss = await startedBoss(resources, connectionString);
  const scheduled = new ScheduledTasks({
    ...options,
    boss,
    database: publicDatabase(pool, { migrate: false }),
  });

  await scheduled.initialize();
  const task = await scheduled.create('owner-1', dailyReport);

  assert.deepEqual(
    {
      schedules: await scheduled.list('owner-1'),
      wakes: (await deployBoss.findJobs(queue)).length,
    },
    { schedules: [task], wakes: 1 },
  );
  await assert.rejects(boss.createQueue(queue), {
    code: '42501',
    message: 'permission denied for table queue',
  });
});

test('every read and write of the schedules is on the given database: a PgBoss whose role reaches only the tables of pg-boss runs one to its review', async (t) => {
  await using resources = new AsyncDisposableStack();
  const server = resources.use(await testPostgres.database());
  await startedBoss(resources, server.connectionString);
  const connectionString = await roleWith(
    resources,
    server,
    (role) => `
      GRANT USAGE ON SCHEMA pgboss TO ${role};
      GRANT SELECT, INSERT, UPDATE, DELETE
        ON ALL TABLES IN SCHEMA pgboss TO ${role};`,
  );
  const boss = await startedBoss(resources, connectionString);
  const executor = new TestExecutor();
  const scheduled = new ScheduledTasks({
    executionConfigSchema: testExecutionConfigSchema,
    boss,
    database: publicDatabase(server.pool()),
    queue: 'scheduled-roles',
    reconciliationIntervalMs: 50,
    executor,
  });
  await using _worker = await scheduled.work(FAST_POLLING);

  const task = await scheduled.create('owner-1', dailyReport);
  const run = await scheduled.runNow('owner-1', task.id, 'now');
  const running = await waitForRun(t, scheduled, 'owner-1', run.id, 'running');
  executor.finish(running.externalExecutionId ?? '', 'completed');
  const completed = await waitForRun(
    t,
    scheduled,
    'owner-1',
    run.id,
    'completed',
  );

  assert.deepEqual(
    {
      schedules: await scheduled.list('owner-1'),
      task: await scheduled.get('owner-1', task.id),
      runs: await scheduled.listRuns('owner-1', task.id),
      pending: await scheduled.listPendingReview('owner-1'),
      cancelled: await scheduled.cancelRun('owner-1', run.id),
    },
    {
      schedules: [task],
      task,
      runs: [completed],
      pending: [completed],
      cancelled: completed,
    },
  );
  await assert.rejects(
    boss.getDb().executeSql('SELECT 1 FROM public.zukhruf_scheduled_tasks'),
    { code: '42501' },
  );
});

test('a queued run survives a restart of the storage, its pg-boss and Scheduled Tasks', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'scheduled-restart-',
  );
  const executor = new TestExecutor();
  const queue = `scheduled-restart-${randomUUID()}`;
  const started = async (resources: AsyncDisposableStack) => {
    const storage = resources.use(
      new EmbeddedAgentStorage({ directory: directory.path }),
    );
    await storage.initialize();
    const scheduled = new ScheduledTasks({
      executionConfigSchema: testExecutionConfigSchema,
      boss: storage.boss,
      database: storage.queueDatabase,
      queue,
      reconciliationIntervalMs: 50,
      executor,
    });
    await scheduled.initialize();
    return scheduled;
  };
  const beforeRestart = async () => {
    await using resources = new AsyncDisposableStack();
    const first = await started(resources);
    const task = await first.create('owner-1', dailyReport);
    return await first.runNow('owner-1', task.id, 'before-restart');
  };
  const run = await beforeRestart();
  await using resources = new AsyncDisposableStack();

  const restarted = await started(resources);
  await using _worker = await restarted.work(FAST_POLLING);

  await waitForRun(t, restarted, 'owner-1', run.id, 'running');
  assert.equal(executor.executions.size, 1);
});

test('real PostgreSQL: three instances that start at once on an empty database all start, and each sees the schedule of another', async () => {
  await using testDatabase = await testPostgres.database();
  const { connectionString } = testDatabase;

  const bosses = Array.from(
    { length: 3 },
    () => new PgBoss({ connectionString, schedule: false }),
  );
  for (const boss of bosses) boss.on('error', () => {});
  const queue = `scheduled-initialize-${randomUUID()}`;
  const instances = bosses.map(
    (boss) =>
      new ScheduledTasks({
        executionConfigSchema: testExecutionConfigSchema,
        boss,
        // One process has one pool and one database.
        database: publicDatabase(testDatabase.pool()),
        queue,
        reconciliationIntervalMs: 50,
        executor: new TestExecutor(),
      }),
  );
  try {
    await Promise.all(bosses.map((boss) => boss.start()));
    const results = await Promise.allSettled(
      instances.map((instance) => instance.initialize()),
    );

    assert.deepEqual(
      results.map((result) => {
        if (result.status === 'fulfilled') return 'initialized';
        const reason: unknown = result.reason;
        return Error.isError(reason) && 'code' in reason ? reason.code : reason;
      }),
      ['initialized', 'initialized', 'initialized'],
    );
    const task = await instances[0].create('owner-1', {
      idempotencyKey: 'concurrent-initialize',
      name: 'Concurrent initialize',
      prompt: 'Visible to every instance',
      recurrence: futureRecurrence(60_000, 'FREQ=DAILY;COUNT=1'),
      timezone: 'UTC',
      executionConfig: { destination: 'postgres' },
    });
    assert.deepEqual(
      (await instances[2].list('owner-1')).map(({ id }) => id),
      [task.id],
    );
  } finally {
    await Promise.all(bosses.map((boss) => boss.stop({ graceful: false })));
  }
});

test('real PostgreSQL competing workers launch one execution for one run', async (t) => {
  await using testDatabase = await testPostgres.database();
  const { connectionString } = testDatabase;

  const pool = testDatabase.pool();
  const firstBoss = new PgBoss({ connectionString, schedule: false });
  const secondBoss = new PgBoss({ connectionString, schedule: false });
  firstBoss.on('error', () => {});
  secondBoss.on('error', () => {});
  await firstBoss.start();
  await secondBoss.start();
  const executor = new TestExecutor();
  const queue = `scheduled-workers-${randomUUID()}`;
  const first = new ScheduledTasks({
    executionConfigSchema: testExecutionConfigSchema,
    boss: firstBoss,
    database: publicDatabase(pool),
    queue,
    reconciliationIntervalMs: 50,
    executor,
  });
  const second = new ScheduledTasks({
    executionConfigSchema: testExecutionConfigSchema,
    boss: secondBoss,
    database: publicDatabase(pool),
    queue,
    reconciliationIntervalMs: 50,
    executor,
  });
  await first.initialize();
  await second.initialize();
  try {
    await using _firstWorker = await first.work(FAST_POLLING);
    await using _secondWorker = await second.work(FAST_POLLING);
    const task = await first.create('owner-1', {
      idempotencyKey: 'competing-workers',
      name: 'Competing workers',
      prompt: 'Launch once',
      recurrence: futureRecurrence(60_000, 'FREQ=DAILY;COUNT=2'),
      timezone: 'UTC',
      executionConfig: { destination: 'postgres' },
    });
    const run = await first.runNow('owner-1', task.id, 'one-run');

    await waitForRun(t, first, 'owner-1', run.id, 'running');
    assert.equal(executor.launches.length, 1);
    assert.equal(executor.executions.size, 1);
  } finally {
    await secondBoss.stop({ graceful: false });
    await firstBoss.stop({ graceful: false });
  }
});

test('real PostgreSQL commits duplicate management calls as one schedule and run', async () => {
  await using testDatabase = await testPostgres.database();
  const { connectionString } = testDatabase;

  const pool = testDatabase.pool();
  const boss = new PgBoss({ connectionString, schedule: false });
  boss.on('error', () => {});
  await boss.start();
  const executor = new TestExecutor();
  const queue = `scheduled-postgres-${randomUUID()}`;
  const scheduled = new ScheduledTasks({
    executionConfigSchema: testExecutionConfigSchema,
    boss,
    database: publicDatabase(pool),
    queue,
    reconciliationIntervalMs: 50,
    executor,
  });
  await scheduled.initialize();
  try {
    const input = {
      idempotencyKey: 'same-create',
      name: 'Same create',
      prompt: 'Persist once',
      recurrence: futureRecurrence(60_000, 'FREQ=DAILY;COUNT=2'),
      timezone: 'UTC',
      executionConfig: { destination: 'postgres' },
    };
    const [first, second] = await Promise.all([
      scheduled.create('owner-1', input),
      scheduled.create('owner-1', input),
    ]);
    assert.equal(first.id, second.id);
    const [firstRun, secondRun] = await Promise.all([
      scheduled.runNow('owner-1', first.id, 'same-run'),
      scheduled.runNow('owner-1', first.id, 'same-run'),
    ]);
    assert.equal(firstRun.id, secondRun.id);
    const jobs = await boss.findJobs<{ kind: string }>(queue);
    const claimable = jobs.filter(
      ({ state }) => state !== 'cancelled' && state !== 'failed',
    );
    assert.equal(
      claimable.filter(({ data }) => data.kind === 'occurrence').length,
      1,
    );
    assert.equal(
      claimable.filter(({ data }) => data.kind === 'dispatch').length,
      1,
    );
  } finally {
    await boss.stop({ graceful: false });
  }
});

async function waitForRun(
  t: TestContext,
  scheduled: ScheduledTasks<TestExecutionConfig>,
  ownerId: string,
  runId: string,
  status: 'running' | 'completed' | 'failed',
) {
  let run = await scheduled.getRun(ownerId, runId);
  await waitFor(
    async () => {
      run = await scheduled.getRun(ownerId, runId);
      assert.equal(run.status, status);
    },
    { signal: t.signal, interval: 20 },
  );
  return run;
}

function futureRecurrence(offsetMs: number, rule: string): string {
  const date = new Date(Date.now() + offsetMs);
  date.setUTCMilliseconds(0);
  const dtstart = date
    .toISOString()
    .replaceAll('-', '')
    .replaceAll(':', '')
    .replace('.000', '');
  return `DTSTART:${dtstart}\nRRULE:${rule}`;
}

function isTerminal(status: ExecutionState['status']): boolean {
  return (
    status === 'completed' || status === 'failed' || status === 'cancelled'
  );
}

test('ScheduledTasks worker disposal waits for an active dispatch before releasing its resources', async () => {
  const entered: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  await using h = await harness();
  h.executor.beforeLaunch = async () => {
    entered.resolve();
    await release.promise;
  };
  const task = await h.scheduled.create('owner', {
    idempotencyKey: 'drain',
    name: 'drain',
    prompt: 'finish dispatching',
    recurrence: futureRecurrence(60_000, 'FREQ=DAILY;COUNT=2'),
    timezone: 'UTC',
    executionConfig: { destination: 'reports' },
  });
  const run = await h.scheduled.runNow('owner', task.id, 'drain');
  const worker = await h.scheduled.work(FAST_POLLING);
  let disposing: PromiseLike<void> | undefined;
  try {
    await entered.promise;
    let worked: 'active' | 'disposed' = 'active';
    disposing = worker[Symbol.asyncDispose]().then(() => {
      worked = 'disposed';
    });
    assert.equal(
      (await h.scheduled.getRun('owner', run.id)).status,
      'dispatching',
    );
    assert.equal(worked, 'active');
    release.resolve();
    await disposing;
    assert.equal((await h.scheduled.getRun('owner', run.id)).status, 'running');
  } finally {
    release.resolve();
    await disposing;
    await worker[Symbol.asyncDispose]();
  }
});
