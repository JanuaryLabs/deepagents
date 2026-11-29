import { PGlite } from '@electric-sql/pglite';
import { open } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PgBoss, fromPglite } from 'pg-boss';
import { z } from 'zod';

import {
  InMemoryContextStore,
  SqliteContextStore,
  SqliteStreamStore,
} from '@deepagents/context';
import {
  type AgentHost,
  AgentRuntime,
  PgBossTurnQueue,
  SqliteMailboxStore,
  defineAgent,
  defineStack,
} from '@deepagents/experimental/zukhruf';

import { buildSandbox } from '../../testing/build-sandbox.fixture.ts';
import { ControlledAgentStorage } from '../../testing/controlled-agent-storage.fixture.ts';
import {
  textResult,
  toolCallResult,
} from '../../testing/stream-results.fixture.ts';
import { streamsFor } from '../../testing/streams-for.fixture.ts';
import { usage } from '../../testing/usage.fixture.ts';
import { userTurn } from '../../testing/user-turn.fixture.ts';

const QUESTION = 'How do I renew my passport in Jordan?';

const stack = defineStack(async (resources) => {
  const database = resources.use(new PGlite());
  const boss = resources.adopt(
    new PgBoss({ db: fromPglite(database), backend: 'pglite' }),
    (boss) => boss.stop({ graceful: false }),
  );
  boss.on('error', (error) => {
    throw error;
  });
  await boss.start();
  return {
    storage: new ControlledAgentStorage({
      queue: await PgBossTurnQueue.create(boss, {
        pollingIntervalSeconds: 0.5,
        schema: 'pgboss',
      }),
      store: new InMemoryContextStore(),
      streams: streamsFor(
        resources.adopt(new SqliteStreamStore(':memory:'), (store) =>
          store.close(),
        ),
      ),
      mailboxStore: resources.use(new SqliteMailboxStore(':memory:')),
    }),
  };
});

function titleResult(title: string) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ title }) }],
    finishReason: { unified: 'stop' as const, raw: '' },
    usage,
    warnings: [],
  };
}

function answeringModel() {
  return new MockLanguageModelV4({ doStream: async () => textResult('Done.') });
}

test('without a title model the first message titles the session', async () => {
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clerk',
      model: answeringModel(),
      sandbox: buildSandbox(),
      instructions: [],
    }),
  );
  await using host = await runtime.initialize(stack);
  await host.work();
  const conversation = { chatId: 'static', userId: 'owner' };

  const turn = await host.enqueue(conversation, userTurn('first', QUESTION));
  await Array.fromAsync(turn.stream);

  assert.deepStrictEqual(
    (await host.listHistory('owner')).map(({ title }) => title),
    [QUESTION],
  );
});

test('a declared title model titles the session once, and a later turn calls it no more', async () => {
  const titleModel = new MockLanguageModelV4({
    doGenerate: async () => titleResult('Passport renewal'),
  });
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clerk',
      model: answeringModel(),
      sandbox: buildSandbox(),
      instructions: [],
      title: { model: titleModel },
    }),
  );
  await using host = await runtime.initialize(stack);
  await host.work();
  const conversation = { chatId: 'generated', userId: 'owner' };

  const first = await host.enqueue(conversation, userTurn('first', QUESTION));
  await Array.fromAsync(first.stream);
  const second = await host.enqueue(
    conversation,
    userTurn('second', 'And the fee?'),
  );
  await Array.fromAsync(second.stream);

  assert.deepStrictEqual(
    (await host.listHistory('owner')).map(({ title }) => title),
    ['Passport renewal'],
  );
  assert.equal(titleModel.doGenerateCalls.length, 1);
});

test('a title model that fails leaves the first message as the title and the turn completes', async () => {
  const titleModel = new MockLanguageModelV4({
    doGenerate: async () => {
      throw new Error('the title model is down');
    },
  });
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clerk',
      model: answeringModel(),
      sandbox: buildSandbox(),
      instructions: [],
      title: { model: titleModel },
    }),
  );
  await using host = await runtime.initialize(stack);
  await host.work();
  const conversation = { chatId: 'failing', userId: 'owner' };

  const turn = await host.enqueue(conversation, userTurn('first', QUESTION));
  await Array.fromAsync(turn.stream);

  assert.equal(titleModel.doGenerateCalls.length, 1);
  assert.equal(
    (await host.observe(conversation).status(turn.id))?.status,
    'completed',
  );
  assert.deepStrictEqual(
    (await host.listHistory('owner')).map(({ title }) => title),
    [QUESTION],
  );
});

test('the answer reaches the client while the title model is still running', async (t) => {
  const release = Promise.withResolvers<void>();
  const titleModel = new MockLanguageModelV4({
    doGenerate: async () => {
      await release.promise;
      return titleResult('Passport renewal');
    },
  });
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clerk',
      model: answeringModel(),
      sandbox: buildSandbox(),
      instructions: [],
      title: { model: titleModel },
    }),
  );
  await using host = await runtime.initialize(stack);
  await host.work();
  const conversation = { chatId: 'streaming', userId: 'owner' };

  const turn = await host.enqueue(conversation, userTurn('first', QUESTION));
  const deltas: string[] = [];
  for await (const chunk of turn.stream) {
    if (chunk.type === 'text-delta') deltas.push(chunk.delta);
    if (deltas.length > 0) break;
  }

  assert.deepStrictEqual(deltas, ['Done.']);
  assert.equal(titleModel.doGenerateCalls.length, 1);
  assert.deepStrictEqual(
    (await host.listHistory('owner')).map(({ title }) => title),
    [QUESTION],
  );
  release.resolve();
  await waitFor(
    async () =>
      assert.deepStrictEqual(
        (await host.listHistory('owner')).map(({ title }) => title),
        ['Passport renewal'],
      ),
    { interval: 50, signal: t.signal },
  );
});

test('a sub-agent chat never calls the title model, even when its declaration names one', async (t) => {
  const titleModel = new MockLanguageModelV4({
    doGenerate: async () => titleResult('Passport renewal'),
  });
  const sandbox = buildSandbox();
  const worker = defineAgent({
    name: 'worker',
    model: answeringModel(),
    sandbox,
    instructions: [],
    title: { model: titleModel },
  });
  const rootModel: MockLanguageModelV4 = new MockLanguageModelV4({
    doStream: async () =>
      rootModel.doStreamCalls.length === 1
        ? toolCallResult({
            toolCallId: 'spawn-1',
            toolName: 'spawn_agent',
            input: JSON.stringify({
              agent_type: 'worker',
              task_name: 'lookup',
              message: 'Find the renewal fee',
              fork_turns: 'none',
            }),
          })
        : textResult('Spawned.'),
  });
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clerk',
      model: rootModel,
      sandbox,
      instructions: [],
      subagents: [worker],
      title: { model: titleModel },
    }),
  );
  await using host = await runtime.initialize(stack);
  await host.work();
  const conversation = { chatId: 'tree', userId: 'owner' };

  const turn = await host.enqueue(conversation, userTurn('first', QUESTION));
  await Array.fromAsync(turn.stream);
  await waitFor(
    async () =>
      assert.deepStrictEqual(
        (await host.listHistory('owner')).flatMap(({ children }) =>
          (children ?? []).map(({ state }) => state),
        ),
        ['completed'],
      ),
    { interval: 50, signal: t.signal },
  );

  assert.equal(titleModel.doGenerateCalls.length, 1);
  assert.deepStrictEqual(
    (await host.listHistory('owner')).map(({ title }) => title),
    ['Passport renewal'],
  );
});

test('setSessionTitle stores the trimmed title, and refuses an empty title and a session the caller does not own', async () => {
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clerk',
      model: answeringModel(),
      sandbox: buildSandbox(),
      instructions: [],
    }),
  );
  await using host = await runtime.initialize(stack);
  await host.work();
  const conversation = { chatId: 'renamed', userId: 'owner' };
  const turn = await host.enqueue(conversation, userTurn('first', QUESTION));
  await Array.fromAsync(turn.stream);

  await host.setSessionTitle(conversation, '  Trip to Amman  ');
  await assert.rejects(host.setSessionTitle(conversation, ' \n '), {
    name: 'EmptySessionTitleError',
  });
  await assert.rejects(
    host.setSessionTitle({ chatId: 'renamed', userId: 'intruder' }, 'Mine'),
    { name: 'ConversationNotFoundError' },
  );
  await assert.rejects(
    host.setSessionTitle({ chatId: 'absent', userId: 'owner' }, 'Mine'),
    { name: 'ConversationNotFoundError' },
  );

  assert.deepStrictEqual(
    (await host.listHistory('owner')).map(({ title }) => title),
    ['Trip to Amman'],
  );
});

test('setSessionTitle rejects with the store failure itself when the store fails, not as a missing session', async () => {
  const database = open(':memory:');
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clerk',
      model: answeringModel(),
      sandbox: buildSandbox(),
      instructions: [],
    }),
  );
  await using host = await runtime.initialize(
    defineStack(async (resources) => {
      const boss = resources.adopt(
        new PgBoss({
          db: fromPglite(resources.use(new PGlite())),
          backend: 'pglite',
        }),
        (boss) => boss.stop({ graceful: false }),
      );
      boss.on('error', (error) => {
        throw error;
      });
      await boss.start();
      return {
        storage: new ControlledAgentStorage({
          queue: await PgBossTurnQueue.create(boss, {
            pollingIntervalSeconds: 0.5,
            schema: 'pgboss',
          }),
          store: new SqliteContextStore(database),
          streams: streamsFor(
            resources.adopt(new SqliteStreamStore(':memory:'), (store) =>
              store.close(),
            ),
          ),
          mailboxStore: resources.use(new SqliteMailboxStore(':memory:')),
        }),
      };
    }),
  );
  await host.work();
  const conversation = { chatId: 'renamed', userId: 'owner' };
  const turn = await host.enqueue(conversation, userTurn('first', QUESTION));
  await Array.fromAsync(turn.stream);
  database.close();

  await assert.rejects(host.setSessionTitle(conversation, 'Trip to Amman'), {
    code: 'ERR_INVALID_STATE',
  });
});

function receipt(
  chatId: string,
  fileId: string,
  name: string,
  mediaType: string,
) {
  return {
    path: `/workspace/uploads/owner/${chatId}/${fileId}`,
    name,
    mediaType,
    size: 1024,
  };
}

function userMessage(id: string, text: string, uploads: readonly object[]) {
  return {
    message: {
      id,
      role: 'user' as const,
      parts: [{ type: 'text' as const, text }],
      metadata: { uploads },
    },
    trigger: 'submit-message' as const,
  };
}

function clerk() {
  return new AgentRuntime(
    defineAgent({
      name: 'clerk',
      model: answeringModel(),
      sandbox: buildSandbox(),
      instructions: [],
    }),
  );
}

async function previews(host: AgentHost) {
  return (await host.listHistory('owner'))
    .map(({ chatId, preview }) => ({ chatId, preview }))
    .toSorted((a, b) => a.chatId.localeCompare(b.chatId));
}

test('an admitted first message lists its session with the message as the preview before any worker runs', async () => {
  await using host = await clerk().initialize(stack);

  await host.enqueue(
    { chatId: 'admitted', userId: 'owner' },
    userTurn('first', QUESTION),
  );

  assert.deepStrictEqual(await previews(host), [
    { chatId: 'admitted', preview: QUESTION },
  ]);
});

test('the preview drops the markers of attached uploads and collapses whitespace', async () => {
  await using host = await clerk().initialize(stack);

  await host.enqueue(
    { chatId: 'attached', userId: 'owner' },
    userMessage(
      'first',
      '[Image #1]\n\n  What does   this lab report\tshow? [Video #2]',
      [
        receipt('attached', 'a', 'lab.png', 'image/png'),
        receipt('attached', 'b', 'scan.mp4', 'video/mp4'),
      ],
    ),
  );

  assert.deepStrictEqual(await previews(host), [
    { chatId: 'attached', preview: 'What does this lab report show?' },
  ]);
});

test('a message that is only attachments previews as its receipt names', async () => {
  await using host = await clerk().initialize(stack);

  await host.enqueue(
    { chatId: 'image-only', userId: 'owner' },
    userMessage('first', '[Image #1] [Image #2]', [
      receipt('image-only', 'a', 'potassium.png', 'image/png'),
      receipt('image-only', 'b', 'ecg.jpg', 'image/jpeg'),
    ]),
  );

  assert.deepStrictEqual(await previews(host), [
    { chatId: 'image-only', preview: 'potassium.png, ecg.jpg' },
  ]);
});

test("a marker with no receipt is the user's own text and stays in the preview", async () => {
  await using host = await clerk().initialize(stack);

  await host.enqueue(
    { chatId: 'typed', userId: 'owner' },
    userTurn('first', 'What does [Image #1] mean?'),
  );
  await host.enqueue(
    { chatId: 'partly', userId: 'owner' },
    userMessage('first', '[Image #1] compare with [Image #2]', [
      receipt('partly', 'a', 'before.png', 'image/png'),
    ]),
  );

  assert.deepStrictEqual(await previews(host), [
    { chatId: 'partly', preview: 'compare with [Image #2]' },
    { chatId: 'typed', preview: 'What does [Image #1] mean?' },
  ]);
});

test("a marker numbered 0 is the user's own text, while a marker of an attached upload is dropped", async () => {
  await using host = await clerk().initialize(stack);

  await host.enqueue(
    { chatId: 'zero', userId: 'owner' },
    userMessage('first', 'see [Image #0] and [Image #1]', [
      receipt('zero', 'a', 'before.png', 'image/png'),
    ]),
  );

  assert.deepStrictEqual(await previews(host), [
    { chatId: 'zero', preview: 'see [Image #0] and' },
  ]);
});

test('a preview longer than 60 characters is cut at 60 and ends with an ellipsis; one of exactly 60 is kept whole', async () => {
  await using host = await clerk().initialize(stack);
  const sixty = 'a'.repeat(59) + 'b';

  await host.enqueue(
    { chatId: 'long', userId: 'owner' },
    userTurn('first', `${sixty}c and more words`),
  );
  await host.enqueue(
    { chatId: 'exact', userId: 'owner' },
    userTurn('first', `  ${sixty}  `),
  );

  assert.deepStrictEqual(await previews(host), [
    { chatId: 'exact', preview: sixty },
    { chatId: 'long', preview: `${sixty}…` },
  ]);
});

test('the 60-character cut counts graphemes, so it splits no emoji and no combining mark', async () => {
  await using host = await clerk().initialize(stack);
  const arabic = 'مَ'.repeat(59);

  await host.enqueue(
    { chatId: 'arabic', userId: 'owner' },
    userTurn('first', `${arabic}👨‍👩‍👧 والمزيد`),
  );

  assert.deepStrictEqual(await previews(host), [
    { chatId: 'arabic', preview: `${arabic}👨‍👩‍👧…` },
  ]);
});

test('a later user message does not change the preview, before or after the turns run', async () => {
  await using host = await clerk().initialize(stack);
  const conversation = { chatId: 'kept', userId: 'owner' };

  const first = await host.enqueue(conversation, userTurn('first', QUESTION));
  const second = await host.enqueue(
    conversation,
    userTurn('second', 'And the fee?'),
  );
  assert.deepStrictEqual(await previews(host), [
    { chatId: 'kept', preview: QUESTION },
  ]);

  await host.work();
  await Array.fromAsync(first.stream);
  await Array.fromAsync(second.stream);
  const third = await host.enqueue(
    conversation,
    userTurn('third', 'Where is the office?'),
  );
  await Array.fromAsync(third.stream);

  assert.deepStrictEqual(await previews(host), [
    { chatId: 'kept', preview: QUESTION },
  ]);
});

test('a first message with no preview leaves the session without one, and a later message after its turn runs gives it none', async () => {
  await using host = await clerk().initialize(stack);
  await host.work();
  const conversation = { chatId: 'blank', userId: 'owner' };

  const first = await host.enqueue(
    conversation,
    userMessage('first', ' \n ', []),
  );
  await Array.fromAsync(first.stream);
  const second = await host.enqueue(conversation, userTurn('second', QUESTION));
  await Array.fromAsync(second.stream);

  assert.deepStrictEqual(await previews(host), [
    { chatId: 'blank', preview: undefined },
  ]);
});

test('a sub-agent chat has no preview, while its root keeps the first message', async (t) => {
  const store = new InMemoryContextStore();
  const sandbox = buildSandbox();
  const worker = defineAgent({
    name: 'worker',
    model: answeringModel(),
    sandbox,
    instructions: [],
  });
  const rootModel: MockLanguageModelV4 = new MockLanguageModelV4({
    doStream: async () =>
      rootModel.doStreamCalls.length === 1
        ? toolCallResult({
            toolCallId: 'spawn-1',
            toolName: 'spawn_agent',
            input: JSON.stringify({
              agent_type: 'worker',
              task_name: 'lookup',
              message: 'Find the renewal fee',
              fork_turns: 'none',
            }),
          })
        : textResult('Spawned.'),
  });
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clerk',
      model: rootModel,
      sandbox,
      instructions: [],
      subagents: [worker],
    }),
  );
  await using host = await runtime.initialize(
    defineStack(async (resources) => {
      const boss = resources.adopt(
        new PgBoss({
          db: fromPglite(resources.use(new PGlite())),
          backend: 'pglite',
        }),
        (boss) => boss.stop({ graceful: false }),
      );
      boss.on('error', (error) => {
        throw error;
      });
      await boss.start();
      return {
        storage: new ControlledAgentStorage({
          queue: await PgBossTurnQueue.create(boss, {
            pollingIntervalSeconds: 0.5,
            schema: 'pgboss',
          }),
          store,
          streams: streamsFor(
            resources.adopt(new SqliteStreamStore(':memory:'), (store) =>
              store.close(),
            ),
          ),
          mailboxStore: resources.use(new SqliteMailboxStore(':memory:')),
        }),
      };
    }),
  );
  await host.work();

  const turn = await host.enqueue(
    { chatId: 'tree', userId: 'owner' },
    userTurn('first', QUESTION),
  );
  await Array.fromAsync(turn.stream);
  await waitFor(
    async () =>
      assert.deepStrictEqual(
        (await host.listHistory('owner')).flatMap(({ children }) =>
          (children ?? []).map(({ state }) => state),
        ),
        ['completed'],
      ),
    { interval: 50, signal: t.signal },
  );

  const zukhrufSchema = z.looseObject({
    zukhruf: z.looseObject({ preview: z.string().optional() }),
  });
  assert.deepStrictEqual(
    (await store.listChats({ userId: 'owner' }))
      .map(({ id, metadata }) => ({
        root: id === 'tree',
        preview: zukhrufSchema.parse(metadata).zukhruf.preview,
      }))
      .toSorted((a, b) => Number(b.root) - Number(a.root)),
    [
      { root: true, preview: QUESTION },
      { root: false, preview: undefined },
    ],
  );
});
