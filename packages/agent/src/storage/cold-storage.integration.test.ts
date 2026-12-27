import { untilAborted } from '@zukhruf/async';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { TemporaryFiles } from '@zukhruf/fs';
import { suite, test } from '@zukhruf/parameterized-test';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert/strict';
import { PgBoss } from 'pg-boss';

import {
  type AgentStorage,
  EmbeddedAgentStorage,
  PgBossTurnQueue,
  PgBossWakeScheduler,
  PostgresAgentStorage,
  type SandboxIdleWake,
  type TurnRef,
  type Wake,
} from '@deepagents/agent';

const testPostgres = new Postgres({ environment: process.env });

const conversation = { chatId: 'child', userId: 'user-1' };
const turn: TurnRef = {
  kind: 'mailbox',
  streamId: 'turn/child#1',
  ...conversation,
};

const TURNS = 'zukhruf-turns';
const WAKES = 'zukhruf-turns-sandbox-idle';

const unobserved = {
  onOrphaned: async () => {},
  onSettled: async () => {},
};

function idleWake(): Wake<SandboxIdleWake> {
  const runAt = new Date(Date.now() - 1_000);
  return {
    id: crypto.randomUUID(),
    runAt,
    data: {
      conversation,
      turnId: turn.streamId,
      scheduledFor: runAt.getTime(),
    },
  };
}

/** A storage that nobody initialized, on an empty database, with the pg-boss that keeps its queues. */
interface ColdHost extends AsyncDisposable {
  readonly storage: AgentStorage;
  readonly boss: PgBoss;
}

async function postgresHost(): Promise<ColdHost> {
  await using resources = new AsyncDisposableStack();
  const server = resources.use(await testPostgres.database());
  const pool = server.pool();
  const boss = new PgBoss({ connectionString: server.connectionString });
  boss.on('error', () => {});
  await boss.start();
  resources.defer(() => boss.stop({ graceful: false }));
  const storage = resources.use(
    new PostgresAgentStorage({
      database: new PostgresDatabase(new NodePostgresQueryable(pool), {
        schema: 'public',
      }),
      pool,
      boss,
      queue: { pollingIntervalSeconds: 0.5 },
    }),
  );
  const owned = resources.move();
  return { storage, boss, [Symbol.asyncDispose]: () => owned.disposeAsync() };
}

async function embeddedHost(): Promise<ColdHost> {
  await using resources = new AsyncDisposableStack();
  const directory = resources.use(
    await new TemporaryFiles().directory('cold-storage-'),
  );
  const storage = resources.use(
    new EmbeddedAgentStorage({ directory: directory.path }),
  );
  const { boss } = storage;
  const owned = resources.move();
  return { storage, boss, [Symbol.asyncDispose]: () => owned.disposeAsync() };
}

/** The methods that `prototype` itself defines, without its constructor and its getters. */
function ownMethods(prototype: object | null): string[] {
  assert.ok(prototype);
  return Object.entries(Object.getOwnPropertyDescriptors(prototype))
    .filter(
      ([name, { value }]) =>
        name !== 'constructor' && typeof value === 'function',
    )
    .map(([name]) => name)
    .toSorted();
}

test('the queues of a storage override every verb of their pg-boss classes but `initialize` and `bind`, so a verb that a class gains later waits for the start too', async () => {
  await using host = await postgresHost();
  const { queue, sandboxIdleWakes } = host.storage;
  const verbs = (prototype: object) =>
    ownMethods(prototype).filter(
      (name) => name !== 'initialize' && name !== 'bind',
    );

  assert.deepStrictEqual(
    {
      queue: ownMethods(Reflect.getPrototypeOf(queue)),
      sandboxIdleWakes: ownMethods(Reflect.getPrototypeOf(sandboxIdleWakes)),
    },
    {
      queue: verbs(PgBossTurnQueue.prototype),
      sandboxIdleWakes: verbs(PgBossWakeScheduler.prototype),
    },
  );
});

/** What `consume` delivers until `queue` holds no job: a second job would be delivered too. */
async function deliveries<T>(
  boss: PgBoss,
  queue: string,
  consume: (handler: (payload: T) => Promise<void>) => Promise<AsyncDisposable>,
  signal: AbortSignal,
): Promise<T[]> {
  const delivered: T[] = [];
  await using _consumer = await consume(async (payload) => {
    delivered.push(payload);
  });
  await waitFor(
    async () => assert.deepStrictEqual(await boss.findJobs(queue), []),
    { interval: 25, signal },
  );
  return delivered;
}

void suite.each(
  [
    { name: 'postgres', makeHost: postgresHost },
    { name: 'embedded', makeHost: embeddedHost },
  ],
  (engine) =>
    suite(`a storage that nobody initialized (${engine.name})`, () => {
      test('takes a pushed turn as its first call and delivers it once', async (t) => {
        await using host = await engine.makeHost();

        await untilAborted(host.storage.queue.push(turn), t.signal);

        assert.deepStrictEqual(
          await deliveries<TurnRef>(
            host.boss,
            TURNS,
            (handler) => host.storage.queue.consume(handler, unobserved),
            t.signal,
          ),
          [turn],
        );
      });

      test('takes a sandbox idle wake as its first call and delivers it once', async (t) => {
        await using host = await engine.makeHost();
        const wake = idleWake();

        await untilAborted(
          host.storage.sandboxIdleWakes.schedule(wake),
          t.signal,
        );

        assert.deepStrictEqual(
          await deliveries<Wake<SandboxIdleWake>>(
            host.boss,
            WAKES,
            (handler) => host.storage.sandboxIdleWakes.consume(handler),
            t.signal,
          ),
          [wake],
        );
      });

      void test.each<{
        verb: string;
        first: (storage: AgentStorage) => Promise<unknown>;
        result: unknown;
      }>(
        [
          {
            verb: 'queue.push',
            first: ({ queue }) => queue.push(turn),
            result: undefined,
          },
          {
            verb: 'queue.getTurnActivity',
            first: ({ queue }) => queue.getTurnActivity(conversation),
            result: 'idle',
          },
          {
            verb: 'queue.getCurrentTurn',
            first: ({ queue }) => queue.getCurrentTurn(conversation),
            result: undefined,
          },
          {
            verb: 'queue.cancel',
            first: ({ queue }) => queue.cancel(turn.streamId),
            result: undefined,
          },
          {
            verb: 'queue.consume',
            first: async ({ queue }) => {
              const seen: TurnRef[] = [];
              const worker = await queue.consume(async (delivered) => {
                seen.push(delivered);
              }, unobserved);
              await worker[Symbol.asyncDispose]();
              return seen;
            },
            result: [],
          },
          {
            verb: 'queue.resumeParked',
            first: ({ queue }) => queue.resumeParked(conversation.chatId),
            result: undefined,
          },
          {
            verb: 'queue.isLost',
            first: ({ queue }) => queue.isLost(turn.streamId, 0),
            result: true,
          },
          {
            verb: 'queue.forget',
            first: ({ queue }) => queue.forget(conversation),
            result: undefined,
          },
          {
            verb: 'sandboxIdleWakes.schedule',
            first: ({ sandboxIdleWakes }) =>
              sandboxIdleWakes.schedule(idleWake()),
            result: undefined,
          },
          {
            verb: 'sandboxIdleWakes.cancel',
            first: ({ sandboxIdleWakes }) =>
              sandboxIdleWakes.cancel(crypto.randomUUID()),
            result: undefined,
          },
          {
            verb: 'sandboxIdleWakes.consume',
            first: async ({ sandboxIdleWakes }) => {
              const seen: Wake<SandboxIdleWake>[] = [];
              const worker = await sandboxIdleWakes.consume(
                async (delivered) => {
                  seen.push(delivered);
                },
              );
              await worker[Symbol.asyncDispose]();
              return seen;
            },
            result: [],
          },
        ],
        ({ verb, first, result }) =>
          test(`has started when its first ${verb} resolves`, async (t) => {
            await using host = await engine.makeHost();

            const returned = await untilAborted(first(host.storage), t.signal);

            // The start makes the wake queue last, and no verb of the turn
            // queue makes it.
            assert.deepStrictEqual(
              {
                returned,
                queues: (await host.boss.getQueues([TURNS, WAKES]))
                  .map(({ name }) => name)
                  .toSorted(),
              },
              { returned: result, queues: [TURNS, WAKES] },
            );
          }),
      );
    }),
);
