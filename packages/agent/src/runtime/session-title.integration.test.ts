import type { LanguageModelV4Prompt } from '@ai-sdk/provider';
import { PGlite } from '@electric-sql/pglite';
import { untilAborted } from '@zukhruf/async';
import type { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { getTestContext, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { PgBoss, fromPglite } from 'pg-boss';
import { z } from 'zod';

import {
  type AgentHost,
  AgentRuntime,
  PgBossTurnQueue,
  defineAgent,
  defineStack,
} from '@deepagents/agent';
import {
  type ContextStore,
  InMemoryContextStore,
  SqliteContextStore,
  SqliteStreamStore,
} from '@deepagents/context';
import { SqliteMailboxStore } from '@deepagents/team';

import { buildSandbox } from '../testing/build-sandbox.fixture.ts';
import { ControlledAgentStorage } from '../testing/controlled-agent-storage.fixture.ts';
import {
  textResult,
  toolCallResult,
} from '../testing/stream-results.fixture.ts';
import { streamsFor } from '../testing/streams-for.fixture.ts';
import { usage } from '../testing/usage.fixture.ts';
import { userTurn } from '../testing/user-turn.fixture.ts';
import { WarningsRecorder } from '../testing/warnings-recorder.fixture.ts';

/** A database in memory that stores `declaration`, applied as a host applies it before a store opens. */
function installed(declaration: SqliteDeclaration): DatabaseSync {
  const database = open(':memory:');
  declaration.apply(database, { rows: 'keep' });
  return database;
}

const QUESTION = 'How do I renew my passport in Jordan?';

/** The test's stack over `store`, for a test that reads the store after its host is disposed. */
function stackOver(store: ContextStore) {
  return defineStack(async (resources) => {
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
        store,
        streams: streamsFor(
          new SqliteStreamStore(
            resources.use(installed(SqliteStreamStore.declaration)),
          ),
        ),
        mailboxStore: new SqliteMailboxStore(
          resources.use(installed(SqliteMailboxStore.declaration)),
        ),
      }),
      clock: globalThis,
    };
  });
}

const stack = defineStack((resources) =>
  stackOver(new InMemoryContextStore())(resources),
);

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

/** The title prompt the title model sees: today's role() prompt as context's XmlRenderer rendered it. */
const TITLE_PROMPT =
  '<role>\n  Generate a short chat title (2-5 words) summarizing the user&apos;s message.\n  \n  Examples:\n  - &quot;what&apos;s the weather in nyc&quot; -&gt; Weather in NYC\n  - &quot;help me write an essay about space&quot; -&gt; Space Essay Help\n  - &quot;hi&quot; -&gt; New Conversation\n  - &quot;debug my python code&quot; -&gt; Python Debugging\n</role>';

async function listed(host: AgentHost) {
  return (await host.listHistory('owner')).map(({ title, preview }) => ({
    title,
    preview,
  }));
}

/** A title model that answers `title` once released, and honours its call's abort. */
function heldTitleModel(title: string) {
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  const signals: AbortSignal[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async ({ abortSignal }) => {
      assert.ok(abortSignal, 'the title call carries an abort signal');
      signals.push(abortSignal);
      await untilAborted(release.promise, abortSignal);
      return titleResult(title);
    },
  });
  return { model, signals, release: () => release.resolve() };
}

function clerkWith(titleModel?: MockLanguageModelV4) {
  return new AgentRuntime(
    defineAgent({
      name: 'clerk',
      model: answeringModel(),
      sandbox: buildSandbox(),
      instructions: [],
      ...(titleModel === undefined ? {} : { title: { model: titleModel } }),
    }),
  );
}

function promptText(prompt: LanguageModelV4Prompt) {
  return prompt.map((message) =>
    message.role === 'system'
      ? { role: message.role, text: message.content }
      : {
          role: message.role,
          text: message.content
            .map((part) => ('text' in part ? part.text : `<${part.type}>`))
            .join(''),
        },
  );
}

test('without a title model a session gets no title, and lists its preview', async (t) => {
  const model = answeringModel();
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clerk',
      model,
      sandbox: buildSandbox(),
      instructions: [],
    }),
  );
  using warnings = new WarningsRecorder(t, getTestContext);
  {
    await using host = await runtime.initialize(stack);
    await host.work();
    const conversation = { chatId: 'untitled', userId: 'owner' };

    const turn = await host.enqueue(conversation, userTurn('first', QUESTION));
    await Array.fromAsync(turn.stream);

    assert.deepStrictEqual(await listed(host), [
      { title: undefined, preview: QUESTION },
    ]);
    // Disposing the host waits for a title call; its warning comes a tick later.
    await host[Symbol.asyncDispose]();
    await setImmediate();
  }

  assert.deepStrictEqual(warnings.list, []);
  assert.deepStrictEqual(model.doGenerateCalls, []);
});

test('a declared title model titles the session once, and a later turn calls it no more', async (t) => {
  const titleModel = new MockLanguageModelV4({
    doGenerate: async () => titleResult('Passport renewal'),
  });
  await using host = await clerkWith(titleModel).initialize(stack);
  await host.work();
  const conversation = { chatId: 'generated', userId: 'owner' };

  const first = await host.enqueue(conversation, userTurn('first', QUESTION));
  await Array.fromAsync(first.stream);
  await waitFor(
    async () =>
      assert.deepStrictEqual(
        (await host.listHistory('owner')).map(({ title }) => title),
        ['Passport renewal'],
      ),
    { interval: 50, signal: t.signal },
  );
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

test('a failed title call writes nothing and warns, and the next turn calls the title model again', async (t) => {
  const titleModel: MockLanguageModelV4 = new MockLanguageModelV4({
    doGenerate: async () => {
      if (titleModel.doGenerateCalls.length === 1) {
        throw new Error('the title model is down');
      }
      return titleResult('Passport renewal');
    },
  });
  await using host = await clerkWith(titleModel).initialize(stack);
  await host.work();
  const conversation = { chatId: 'retried', userId: 'owner' };
  using warnings = new WarningsRecorder(t, getTestContext);
  const first = await host.enqueue(conversation, userTurn('first', QUESTION));
  await Array.fromAsync(first.stream);
  await waitFor(
    () =>
      assert.deepStrictEqual(
        warnings.list.map((warning) => ({
          name: warning.name,
          code: 'code' in warning ? warning.code : undefined,
        })),
        [
          {
            name: 'SessionTitleWarning',
            code: 'DEEPAGENTS_ZUKHRUF_SESSION_TITLE_FAILED',
          },
        ],
      ),
    { interval: 50, signal: t.signal },
  );
  assert.deepStrictEqual(await listed(host), [
    { title: undefined, preview: QUESTION },
  ]);

  const second = await host.enqueue(
    conversation,
    userTurn('second', 'And the fee?'),
  );
  await Array.fromAsync(second.stream);
  await waitFor(
    async () =>
      assert.deepStrictEqual(await listed(host), [
        { title: 'Passport renewal', preview: QUESTION },
      ]),
    { interval: 50, signal: t.signal },
  );

  assert.equal(titleModel.doGenerateCalls.length, 2);
});

test('an empty title counts as a failed title call: nothing is written and it warns', async (t) => {
  const titleModel = new MockLanguageModelV4({
    doGenerate: async () => titleResult(' \n '),
  });
  await using host = await clerkWith(titleModel).initialize(stack);
  await host.work();
  const conversation = { chatId: 'blank-title', userId: 'owner' };
  using warnings = new WarningsRecorder(t, getTestContext);
  const turn = await host.enqueue(conversation, userTurn('first', QUESTION));
  await Array.fromAsync(turn.stream);
  await waitFor(
    () =>
      assert.deepStrictEqual(
        warnings.list.map(({ name }) => name),
        ['SessionTitleWarning'],
      ),
    { interval: 50, signal: t.signal },
  );

  assert.deepStrictEqual(await listed(host), [
    { title: undefined, preview: QUESTION },
  ]);
});

test('the turn ends, with its answer stored, while the title model is still held', async (t) => {
  const title = heldTitleModel('Passport renewal');
  await using host = await clerkWith(title.model).initialize(stack);
  await host.work();
  const conversation = { chatId: 'held', userId: 'owner' };

  const turn = await host.enqueue(conversation, userTurn('first', QUESTION));
  const chunks = await untilAborted(Array.fromAsync(turn.stream), t.signal);
  await waitFor(() => assert.equal(title.model.doGenerateCalls.length, 1), {
    interval: 50,
    signal: t.signal,
  });

  assert.deepStrictEqual(
    {
      answered: chunks.some((chunk) => chunk.type === 'text-delta'),
      status: (await host.observe(conversation).status(turn.id))?.status,
      roles: (await host.observe(conversation).engine.getMessages()).map(
        ({ role }) => role,
      ),
      listed: await listed(host),
      held: title.signals.map(({ aborted }) => aborted),
    },
    {
      answered: true,
      status: 'completed',
      roles: ['user', 'assistant'],
      listed: [{ title: undefined, preview: QUESTION }],
      held: [false],
    },
  );
  title.release();
  await waitFor(
    async () =>
      assert.deepStrictEqual(await listed(host), [
        { title: 'Passport renewal', preview: QUESTION },
      ]),
    { interval: 50, signal: t.signal },
  );
});

test('the title model is asked with the title prompt and the whole first message, without its upload markers', async (t) => {
  const titleModel = new MockLanguageModelV4({
    doGenerate: async () => titleResult('Potassium lab report'),
  });
  await using host = await clerkWith(titleModel).initialize(stack);
  await host.work();
  const conversation = { chatId: 'attached', userId: 'owner' };
  const question = `[Image #1] What does this lab report show? ${'The potassium is high. '.repeat(4)}`;

  const turn = await host.enqueue(
    conversation,
    userMessage('first', question, [
      receipt('attached', 'a', 'lab.png', 'image/png'),
    ]),
  );
  await Array.fromAsync(turn.stream);
  await waitFor(() => assert.equal(titleModel.doGenerateCalls.length, 1), {
    interval: 50,
    signal: t.signal,
  });

  assert.deepStrictEqual(
    titleModel.doGenerateCalls.map(({ prompt, responseFormat }) => ({
      format: responseFormat?.type,
      prompt: promptText(prompt),
    })),
    [
      {
        format: 'json',
        prompt: [
          { role: 'system', text: TITLE_PROMPT },
          {
            role: 'user',
            text: `What does this lab report show? ${'The potassium is high. '.repeat(4).trim()}`,
          },
        ],
      },
    ],
  );
});

test('Stop ends the turn but not its title call, and disposing the host aborts the call', async (t) => {
  const title = heldTitleModel('Passport renewal');
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clerk',
      // Answers until its call is aborted, so Stop finds the turn running.
      model: new MockLanguageModelV4({
        doStream: async ({ abortSignal }) => ({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'text-start', id: 'text-1' });
              abortSignal?.addEventListener(
                'abort',
                () => controller.error(abortSignal.reason),
                { once: true },
              );
            },
          }),
        }),
      }),
      sandbox: buildSandbox(),
      instructions: [],
      title: { model: title.model },
    }),
  );
  const store = new InMemoryContextStore();
  await using host = await runtime.initialize(stackOver(store));
  await host.work();
  const conversation = { chatId: 'stopped', userId: 'owner' };

  const turn = await host.enqueue(conversation, userTurn('first', QUESTION));
  await waitFor(() => assert.equal(title.model.doGenerateCalls.length, 1), {
    interval: 50,
    signal: t.signal,
  });
  await host.observe(conversation).cancel(turn.id);
  await untilAborted(Array.fromAsync(turn.stream), t.signal);
  const afterStop = title.signals.map(({ aborted }) => aborted);
  await host[Symbol.asyncDispose]();

  title.release();

  assert.deepStrictEqual(
    {
      afterStop,
      afterShutdown: title.signals.map(({ aborted }) => aborted),
      title: (await store.getChat('stopped'))?.title,
    },
    { afterStop: [false], afterShutdown: [true], title: undefined },
  );
});

test('a second title call does not overwrite the title the first one wrote', async (t) => {
  const first: PromiseWithResolvers<void> = Promise.withResolvers();
  const second: PromiseWithResolvers<void> = Promise.withResolvers();
  const titleModel: MockLanguageModelV4 = new MockLanguageModelV4({
    doGenerate: async () => {
      if (titleModel.doGenerateCalls.length === 1) {
        await first.promise;
        return titleResult('Passport renewal');
      }
      await second.promise;
      return titleResult('Renewal fee');
    },
  });
  const store = new InMemoryContextStore();
  await using host = await clerkWith(titleModel).initialize(stackOver(store));
  await host.work();
  const conversation = { chatId: 'raced', userId: 'owner' };

  const firstTurn = await host.enqueue(
    conversation,
    userTurn('first', QUESTION),
  );
  await untilAborted(Array.fromAsync(firstTurn.stream), t.signal);
  const secondTurn = await host.enqueue(
    conversation,
    userTurn('second', 'And the fee?'),
  );
  await untilAborted(Array.fromAsync(secondTurn.stream), t.signal);
  await waitFor(() => assert.equal(titleModel.doGenerateCalls.length, 2), {
    interval: 50,
    signal: t.signal,
  });
  first.resolve();
  await waitFor(
    async () =>
      assert.deepStrictEqual(await listed(host), [
        { title: 'Passport renewal', preview: QUESTION },
      ]),
    { interval: 50, signal: t.signal },
  );
  second.resolve();
  await host[Symbol.asyncDispose]();

  assert.deepStrictEqual(
    {
      title: (await store.getChat('raced'))?.title,
      asked: titleModel.doGenerateCalls.map(({ prompt }) =>
        promptText(prompt).at(-1),
      ),
    },
    {
      title: 'Passport renewal',
      asked: [
        { role: 'user', text: QUESTION },
        { role: 'user', text: QUESTION },
      ],
    },
  );
});

test("the title call reports to the turn's telemetry under its own functionId", async (t) => {
  const starts: { operationId: unknown; functionId: unknown }[] = [];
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
      telemetry: { functionId: 'clerk.turn' },
      plugins: [
        {
          name: 'recorder',
          create: () => ({
            telemetry: () => ({
              onStart(event) {
                starts.push({
                  operationId: event.operationId,
                  functionId:
                    'functionId' in event ? event.functionId : undefined,
                });
              },
            }),
          }),
        },
      ],
    }),
  );
  await using host = await runtime.initialize(stack);
  await host.work();
  const conversation = { chatId: 'traced', userId: 'owner' };

  const turn = await host.enqueue(conversation, userTurn('first', QUESTION));
  await Array.fromAsync(turn.stream);
  await waitFor(
    async () =>
      assert.deepStrictEqual(
        (await host.listHistory('owner')).map(({ title }) => title),
        ['Passport renewal'],
      ),
    { interval: 50, signal: t.signal },
  );

  assert.deepStrictEqual(
    starts.toSorted((a, b) =>
      String(a.operationId).localeCompare(String(b.operationId)),
    ),
    [
      { operationId: 'ai.generateText', functionId: 'zukhruf.session-title' },
      { operationId: 'ai.streamText', functionId: 'clerk.turn' },
    ],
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

  await waitFor(
    async () =>
      assert.deepStrictEqual(
        (await host.listHistory('owner')).map(({ title }) => title),
        ['Passport renewal'],
      ),
    { interval: 50, signal: t.signal },
  );
  assert.equal(titleModel.doGenerateCalls.length, 1);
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
  SqliteContextStore.declaration.apply(database, { rows: 'keep' });
  SqliteContextStore.searchDeclaration.apply(database, { rows: 'replace' });
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clerk',
      model: answeringModel(),
      sandbox: buildSandbox(),
      instructions: [],
    }),
  );
  await using host = await runtime.initialize(
    stackOver(new SqliteContextStore(database)),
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
  await using host = await runtime.initialize(stackOver(store));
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
