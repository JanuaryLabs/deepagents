import { PGlite } from '@electric-sql/pglite';
import { test } from '@zukhruf/parameterized-test';
import type { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { MockLanguageModelV4 } from 'ai/test';
import { Hono } from 'hono';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { PgBoss, fromPglite } from 'pg-boss';

import {
  AgentPluginCapability,
  type AgentPluginDefinition,
  AgentRuntime,
  PgBossTurnQueue,
  defineAgent,
  defineSandbox,
  defineStack,
} from '@deepagents/agent';
import { type HttpEnv, http } from '@deepagents/agent/http';
import { SqliteContextStore, SqliteStreamStore } from '@deepagents/context';
import { VirtualSandboxEnvironment } from '@deepagents/sandbox/virtual';
import { SqliteMailboxStore } from '@deepagents/team';

import { ControlledAgentStorage } from '../testing/controlled-agent-storage.fixture.ts';
import { textResult } from '../testing/stream-results.fixture.ts';
import { streamsFor } from '../testing/streams-for.fixture.ts';
import { userTurn } from '../testing/user-turn.fixture.ts';

/** A database in memory that stores `declaration`, applied as a host applies it before a store opens. */
function installed(declaration: SqliteDeclaration): DatabaseSync {
  const database = open(':memory:');
  declaration.apply(database, { rows: 'keep' });
  return database;
}

/** A database in memory that stores the context store's tables and search index, applied as a host applies them. */
function installedContext(): DatabaseSync {
  const database = open(':memory:');
  SqliteContextStore.declaration.apply(database, { rows: 'keep' });
  SqliteContextStore.searchDeclaration.apply(database, { rows: 'replace' });
  return database;
}

const model = new MockLanguageModelV4({
  doStream: async () => textResult('hello from the stack'),
});
const root = defineAgent({
  name: 'stack-test',
  model,
  instructions: [],
  sandbox: defineSandbox(new VirtualSandboxEnvironment()),
});

async function adapters(resources: AsyncDisposableStack) {
  const database = resources.use(new PGlite());
  const boss = resources.adopt(
    new PgBoss({ db: fromPglite(database), backend: 'pglite' }),
    (boss) => boss.stop({ graceful: false }),
  );
  boss.on('error', (error) => {
    throw error;
  });
  await boss.start();
  const queue = await PgBossTurnQueue.create(boss, {
    pollingIntervalSeconds: 0.5,
    schema: 'pgboss',
  });
  const streamStore = new SqliteStreamStore(
    resources.use(installed(SqliteStreamStore.declaration)),
  );
  return {
    store: new SqliteContextStore(resources.use(installedContext())),
    streams: streamsFor(streamStore),
    queue,
    mailboxStore: new SqliteMailboxStore(
      resources.use(installed(SqliteMailboxStore.declaration)),
    ),
  };
}

const conversation = { chatId: 'stack-chat', userId: 'user' };

test('one setup creates independent ready hosts with plugins, HTTP, and queued turns', async () => {
  let opens = 0;
  const value = new AgentPluginCapability<number>('test.instance');
  const plugin: AgentPluginDefinition<{
    instance: number;
    initializations: readonly unknown[];
  }> = {
    name: 'bound',
    capabilities: [value],
    create: (bindings) => {
      const instance = bindings.get(value);
      const initializations: unknown[] = [];
      return {
        async initialize(pluginHost) {
          await Promise.resolve();
          initializations.push(pluginHost);
          return { instance, initializations };
        },
      };
    },
  };
  const stack = defineStack(async (resources) => {
    const instance = ++opens;
    return {
      storage: new ControlledAgentStorage(await adapters(resources)),
      clock: globalThis,
      bindings: [value.bind(instance)],
    };
  });
  const setup = new AgentRuntime(defineAgent({ ...root, plugins: [plugin] }));
  assert.equal(opens, 0);
  assert.equal('enqueue' in setup, false);
  assert.equal('observe' in setup, false);
  assert.equal('work' in setup, false);
  assert.equal(Symbol.asyncDispose in setup, false);

  await using hosts = new AsyncDisposableStack();
  const [host, second] = await Promise.all([
    setup.initialize(stack).then((host) => hosts.use(host)),
    setup.initialize(stack).then((host) => hosts.use(host)),
  ]);
  assert.equal(opens, 2);
  assert.notEqual(host, second);
  assert.equal(host.plugin(plugin).instance, 1);
  assert.equal(second.plugin(plugin).instance, 2);
  assert.equal(host.plugin(plugin).initializations.length, 1);
  assert.equal(second.plugin(plugin).initializations.length, 1);
  assert.equal(host.info.root, root.name);

  const app = new Hono<HttpEnv>();
  app.use((context, next) => {
    context.set('userId', 'user');
    return next();
  });
  app.route('/', http(host));
  const info = await app.request('/info');
  assert.equal(info.status, 200);
  assert.partialDeepStrictEqual(await info.json(), { root: root.name });

  const turn = await host.enqueue(
    conversation,
    userTurn(crypto.randomUUID(), 'hello'),
  );
  assert.equal(
    (await host.observe(conversation).status(turn.id))?.status,
    'queued',
  );
  await host.work();
  const chunks = await Array.fromAsync(turn.stream);
  assert.equal(
    chunks
      .filter((chunk) => chunk.type === 'text-delta')
      .map((chunk) => chunk.delta)
      .join(''),
    'hello from the stack',
  );
  assert.equal(
    (await host.observe(conversation).status(turn.id))?.status,
    'completed',
  );
  assert.equal((await host.listHistory('user')).length, 1);
  assert.equal(await second.sessionExists(conversation), false);
});

test('stack failure rolls back in reverse order and does not poison the setup', async () => {
  const closed: string[] = [];
  const startupError = new Error('stack failed');
  const cleanupError = new Error('cleanup failed');
  const setup = new AgentRuntime(root);
  const stack = defineStack(async (resources) => {
    resources.defer(() => {
      closed.push('first');
    });
    resources.defer(() => {
      closed.push('second');
      throw cleanupError;
    });
    throw startupError;
  });
  const failed = await setup.initialize(stack).catch((error: unknown) => error);
  assert.ok(failed instanceof SuppressedError);
  assert.equal(failed.error, cleanupError);
  assert.equal(failed.suppressed, startupError);
  assert.deepEqual(closed, ['second', 'first']);
  await assert.rejects(setup.initialize(stack), SuppressedError);
  assert.deepEqual(closed, ['second', 'first', 'second', 'first']);
  const validStack = defineStack(async (resources) => ({
    storage: new ControlledAgentStorage(await adapters(resources)),
    clock: globalThis,
  }));
  await using host = await setup.initialize(validStack);
  assert.equal(host.info.root, root.name);
});

test('plugin initialization failure closes contributions before stack resources', async () => {
  const closed: string[] = [];
  const first: AgentPluginDefinition = {
    name: 'first',
    create: () => ({
      initialize: async () => ({
        [Symbol.asyncDispose]: async () => {
          closed.push('plugin');
        },
      }),
    }),
  };
  const failing: AgentPluginDefinition = {
    name: 'failing',
    create: () => ({
      initialize: async () => {
        throw new Error('plugin failed');
      },
    }),
  };
  const setup = new AgentRuntime(
    defineAgent({ ...root, plugins: [first, failing] }),
  );
  const stack = defineStack(async (resources) => {
    resources.defer(() => {
      closed.push('stack');
    });
    return {
      storage: new ControlledAgentStorage(await adapters(resources)),
      clock: globalThis,
    };
  });
  await assert.rejects(setup.initialize(stack), /plugin failed/);
  assert.deepEqual(closed, ['plugin', 'stack']);
});

test('a ready host waits for worker startup, then closes workers before plugins and data', async () => {
  const entered: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  const workerEntered: PromiseWithResolvers<void> = Promise.withResolvers();
  const releaseWorker: PromiseWithResolvers<void> = Promise.withResolvers();
  const closed: string[] = [];
  const plugin: AgentPluginDefinition = {
    name: 'lifetime',
    create: () => ({
      initialize: async () => ({
        [Symbol.asyncDispose]: async () => {
          closed.push('plugin');
        },
        work: async () => {
          workerEntered.resolve();
          await releaseWorker.promise;
          return {
            [Symbol.asyncDispose]: async () => {
              closed.push('worker');
            },
          };
        },
      }),
    }),
  };
  const setup = new AgentRuntime(defineAgent({ ...root, plugins: [plugin] }));
  const stack = defineStack(async (resources) => {
    resources.defer(() => {
      closed.push('stack');
    });
    entered.resolve();
    await release.promise;
    return {
      storage: new ControlledAgentStorage(await adapters(resources)),
      clock: globalThis,
    };
  });
  const opening = setup.initialize(stack);
  await entered.promise;
  assert.deepEqual(closed, []);
  release.resolve();
  await using host = await opening;
  const working = host.work();
  await workerEntered.promise;
  const disposing = host[Symbol.asyncDispose]();
  assert.deepEqual(closed, []);
  releaseWorker.resolve();
  const worker = await working;
  await disposing;
  assert.deepEqual(closed, ['worker', 'plugin', 'stack']);
  await worker[Symbol.asyncDispose]();
  assert.deepEqual(closed, ['worker', 'plugin', 'stack']);
  assert.throws(() => host.work(), ReferenceError);
});

test('borrowed adapters survive their initialized host', async () => {
  const setup = new AgentRuntime(root);
  await using resources = new AsyncDisposableStack();
  const options = await adapters(resources);
  const stack = defineStack(async () => ({
    storage: new ControlledAgentStorage(options),
    clock: globalThis,
  }));
  const host = await setup.initialize(stack);
  assert.equal(host.info.root, root.name);
  await host.createSession(conversation);
  await host[Symbol.asyncDispose]();
  assert.equal(
    (await options.store.getChat(conversation.chatId))?.userId,
    conversation.userId,
  );
  await using reopened = await setup.initialize(stack);
  assert.equal(await reopened.sessionExists(conversation), true);
});

void test.each(['owned', 'borrowed'], (ownership) =>
  test(`a host with ${ownership} adapters drains an active turn before closing resources`, async () => {
    await using sharedResources = new AsyncDisposableStack();
    const entered: PromiseWithResolvers<void> = Promise.withResolvers();
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const events: string[] = [];
    let options: Awaited<ReturnType<typeof adapters>> | undefined;
    const plugin: AgentPluginDefinition = {
      name: 'cleanup',
      create: () => ({
        initialize: async () => ({
          [Symbol.asyncDispose]: async () => {
            assert.ok(options);
            assert.equal(
              await options.queue.getTurnActivity(conversation),
              'idle',
            );
            assert.equal(
              (await options.store.getChat(conversation.chatId))?.userId,
              conversation.userId,
            );
            events.push('plugin closed');
          },
        }),
      }),
    };
    const setup = new AgentRuntime(
      defineAgent({
        ...root,
        model: new MockLanguageModelV4({
          doStream: async (options) => {
            entered.resolve();
            await release.promise;
            events.push('model completed');
            return model.doStream(options);
          },
        }),
        plugins: [plugin],
      }),
    );
    const stack = defineStack(async (resources) => {
      resources.defer(() => {
        events.push('stack closed');
      });
      options = await adapters(
        ownership === 'owned' ? resources : sharedResources,
      );
      return {
        storage: new ControlledAgentStorage(options),
        clock: globalThis,
      };
    });
    const host = await setup.initialize(stack);
    let disposing: Promise<void> | undefined;
    try {
      await host.work();
      const turn = await host.enqueue(
        conversation,
        userTurn(crypto.randomUUID(), 'wait for me'),
      );
      await turn.stream.cancel();
      await entered.promise;
      disposing = host[Symbol.asyncDispose]();
      const { setImmediate } = await import('node:timers/promises');
      await setImmediate();
      assert.deepEqual(events, []);
      release.resolve();
      await disposing;
      assert.deepEqual(events, [
        'model completed',
        'plugin closed',
        'stack closed',
      ]);
      assert.ok(options);
      if (ownership === 'borrowed') {
        assert.equal(
          (await options.store.getChat(conversation.chatId))?.userId,
          conversation.userId,
        );
        assert.equal(
          (await options.streams.store.getStream(turn.id))?.status,
          'completed',
        );
        assert.equal(
          await options.mailboxStore.hasPending(conversation),
          false,
        );
        assert.equal(await options.queue.getTurnActivity(conversation), 'idle');
      } else {
        await assert.rejects(
          options.store.getChat(conversation.chatId),
          /not open/,
        );
        await assert.rejects(
          options.streams.store.getStream(turn.id),
          /not open/,
        );
        await assert.rejects(
          options.mailboxStore.hasPending(conversation),
          /not open/,
        );
        await assert.rejects(
          options.queue.getTurnActivity(conversation),
          /closed/,
        );
      }
    } finally {
      release.resolve();
      await disposing;
      await host[Symbol.asyncDispose]();
    }
  }),
);
