import type {
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
} from '@ai-sdk/provider';
import { PGlite } from '@electric-sql/pglite';
import type { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { PgBoss, fromPglite } from 'pg-boss';

import {
  AgentRuntime,
  PgBossTurnQueue,
  defineAgent,
  defineSandbox,
  defineStack,
} from '@deepagents/agent';
import { SqliteContextStore, SqliteStreamStore } from '@deepagents/context';
import { VirtualSandboxEnvironment } from '@deepagents/sandbox/virtual';
import { SqliteMailboxStore } from '@deepagents/team';

import { ControlledAgentStorage } from '../testing/controlled-agent-storage.fixture.ts';
import { streamsFor } from '../testing/streams-for.fixture.ts';
import { usage } from '../testing/usage.fixture.ts';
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
  const store = new SqliteStreamStore(
    resources.use(installed(SqliteStreamStore.declaration)),
  );
  return {
    storage: new ControlledAgentStorage({
      queue: await PgBossTurnQueue.create(boss, {
        pollingIntervalSeconds: 0.5,
        schema: 'pgboss',
      }),
      store: new SqliteContextStore(resources.use(installedContext())),
      streams: streamsFor(store),
      mailboxStore: new SqliteMailboxStore(
        resources.use(installed(SqliteMailboxStore.declaration)),
      ),
    }),
    clock: globalThis,
  };
});

const answer = (): LanguageModelV4StreamResult => ({
  stream: ReadableStream.from<LanguageModelV4StreamPart>([
    { type: 'text-start', id: 'answer' },
    { type: 'text-delta', id: 'answer', delta: 'Done.' },
    { type: 'text-end', id: 'answer' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage,
    },
  ]),
});

const sandbox = () => defineSandbox(new VirtualSandboxEnvironment());

const titleResult = (title: string) => ({
  content: [{ type: 'text' as const, text: JSON.stringify({ title }) }],
  finishReason: { unified: 'stop' as const, raw: '' },
  usage,
  warnings: [],
});

test('the title model call carries the providerOptions the turn computes', async (t) => {
  const titleModel = new MockLanguageModelV4({
    doGenerate: async () => titleResult('Apixaban renal dosing'),
  });
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clinician',
      model: new MockLanguageModelV4({ doStream: async () => answer() }),
      instructions: [],
      sandbox: sandbox(),
      title: { model: titleModel },
      providerOptions: ({ conversation }) => ({
        openrouter: { user: conversation.userId, provider: { zdr: true } },
      }),
    }),
  );
  await using host = await runtime.initialize(stack);
  await host.work();
  const conversation = { chatId: 'titled', userId: 'doctor-1' };

  const turn = await host.enqueue(
    conversation,
    userTurn('first', 'Apixaban dose in renal impairment?'),
  );
  await Array.fromAsync(turn.stream);
  await waitFor(
    async () =>
      assert.deepStrictEqual(
        (await host.listHistory('doctor-1')).map(({ title }) => title),
        ['Apixaban renal dosing'],
      ),
    { interval: 50, signal: t.signal },
  );

  assert.deepStrictEqual(
    titleModel.doGenerateCalls.map((call) => call.providerOptions),
    [{ openrouter: { user: 'doctor-1', provider: { zdr: true } } }],
  );
});

test('a title model without declaration providerOptions is called with none', async (t) => {
  const titleModel = new MockLanguageModelV4({
    doGenerate: async () => titleResult('Passport renewal'),
  });
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clerk',
      model: new MockLanguageModelV4({ doStream: async () => answer() }),
      instructions: [],
      sandbox: sandbox(),
      title: { model: titleModel },
    }),
  );
  await using host = await runtime.initialize(stack);
  await host.work();
  const conversation = { chatId: 'plain', userId: 'owner' };

  const turn = await host.enqueue(conversation, userTurn('first', 'Hello.'));
  await Array.fromAsync(turn.stream);
  await waitFor(() => assert.equal(titleModel.doGenerateCalls.length, 1), {
    interval: 50,
    signal: t.signal,
  });

  assert.deepStrictEqual(
    titleModel.doGenerateCalls.map((call) => call.providerOptions),
    [undefined],
  );
});
