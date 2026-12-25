import type {
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
} from '@ai-sdk/provider';
import { PGlite } from '@electric-sql/pglite';
import type { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { PgBoss, fromPglite } from 'pg-boss';
import { z } from 'zod';

import {
  AgentRuntime,
  PgBossTurnQueue,
  defineAgent,
  defineSandbox,
  defineStack,
  defineTool,
  turnContextSchema,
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

const callTools = (...toolNames: string[]): LanguageModelV4StreamResult => ({
  stream: ReadableStream.from<LanguageModelV4StreamPart>([
    ...toolNames.map((toolName): LanguageModelV4StreamPart => ({
      type: 'tool-call',
      toolCallId: `${toolName}-call`,
      toolName,
      input: '{}',
    })),
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls', raw: undefined },
      usage,
    },
  ]),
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

test('a declared tool gets the part of the turn context its contextSchema names', async () => {
  const model: MockLanguageModelV4 = new MockLanguageModelV4({
    doStream: async () =>
      model.doStreamCalls.length === 1
        ? callTools('patient', 'whoami')
        : answer(),
  });
  const seen: Record<string, unknown> = {};
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clinician',
      model,
      instructions: [],
      sandbox: defineSandbox(new VirtualSandboxEnvironment()),
      tools: {
        patient: defineTool({
          description: "Read this question's patient",
          inputSchema: z.object({}),
          contextSchema: turnContextSchema.pick({ conversation: true }),
          execute: (_input, { context }) => {
            seen.patient = context;
            return context.conversation.chatId;
          },
        }),
        whoami: defineTool({
          description: 'Name the agent that runs this turn',
          inputSchema: z.object({}),
          contextSchema: turnContextSchema,
          execute: (_input, { context }) => {
            seen.whoami = context;
            return context.agentPath;
          },
        }),
      },
    }),
  );
  await using host = await runtime.initialize(stack);
  await host.work();
  const conversation = { chatId: 'question-1', userId: 'doctor-1' };

  const turn = await host.enqueue(conversation, userTurn('first', 'Dose?'));
  await Array.fromAsync(turn.stream);

  assert.deepStrictEqual(
    {
      status: (await host.observe(conversation).status(turn.id))?.status,
      seen,
    },
    {
      status: 'completed',
      seen: {
        patient: { conversation },
        whoami: {
          conversation,
          treeId: 'question-1',
          streamId: turn.id,
          agentName: 'clinician',
          agentPath: '/root',
        },
      },
    },
  );
});

test('each conversation on one runtime gives a declared tool its own conversation', async () => {
  const model: MockLanguageModelV4 = new MockLanguageModelV4({
    doStream: async () =>
      model.doStreamCalls.length % 2 === 1 ? callTools('patient') : answer(),
  });
  const seen: unknown[] = [];
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clinician',
      model,
      instructions: [],
      sandbox: defineSandbox(new VirtualSandboxEnvironment()),
      tools: {
        patient: defineTool({
          description: "Read this question's patient",
          inputSchema: z.object({}),
          contextSchema: turnContextSchema,
          execute: (_input, { context }) => {
            seen.push(context);
            return context.conversation.chatId;
          },
        }),
      },
    }),
  );
  await using host = await runtime.initialize(stack);
  await host.work();
  const first = { chatId: 'question-1', userId: 'doctor-1' };
  const second = { chatId: 'question-2', userId: 'doctor-2' };

  const one = await host.enqueue(first, userTurn('one', 'Dose?'));
  await Array.fromAsync(one.stream);
  const two = await host.enqueue(second, userTurn('two', 'Interactions?'));
  await Array.fromAsync(two.stream);

  assert.deepStrictEqual(seen, [
    {
      conversation: first,
      treeId: 'question-1',
      streamId: one.id,
      agentName: 'clinician',
      agentPath: '/root',
    },
    {
      conversation: second,
      treeId: 'question-2',
      streamId: two.id,
      agentName: 'clinician',
      agentPath: '/root',
    },
  ]);
});

test('a plugin tool gets the turn context, from create() and from initialize()', async () => {
  const model: MockLanguageModelV4 = new MockLanguageModelV4({
    doStream: async () =>
      model.doStreamCalls.length === 1
        ? callTools('declared', 'created', 'initialized')
        : answer(),
  });
  const seen: Record<string, unknown> = {};
  const defineContextTool = (name: string) =>
    defineTool({
      description: `Read the conversation as ${name}`,
      inputSchema: z.object({}),
      contextSchema: turnContextSchema.pick({ conversation: true }),
      execute: (_input, { context }) => {
        seen[name] = context;
        return context.conversation.chatId;
      },
    });
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clinician',
      model,
      instructions: [],
      sandbox: defineSandbox(new VirtualSandboxEnvironment()),
      tools: { declared: defineContextTool('declared') },
      plugins: [
        {
          name: 'clinic',
          create: () => ({
            tools: { created: defineContextTool('created') },
            initialize: async () => ({
              tools: { initialized: defineContextTool('initialized') },
            }),
          }),
        },
      ],
    }),
  );
  await using host = await runtime.initialize(stack);
  await host.work();
  const conversation = { chatId: 'question-1', userId: 'doctor-1' };

  const turn = await host.enqueue(conversation, userTurn('first', 'Dose?'));
  await Array.fromAsync(turn.stream);

  assert.deepStrictEqual(
    {
      status: (await host.observe(conversation).status(turn.id))?.status,
      seen,
    },
    {
      status: 'completed',
      seen: {
        declared: { conversation },
        created: { conversation },
        initialized: { conversation },
      },
    },
  );
});
