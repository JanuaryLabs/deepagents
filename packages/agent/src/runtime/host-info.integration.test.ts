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

test('host.info lists every tool the model gets: declared, sandbox, collaboration and plugin tools, those of initialize() included', async () => {
  const model: MockLanguageModelV4 = new MockLanguageModelV4({
    doStream: async () => answer(),
  });
  const named = (name: string) =>
    defineTool({
      description: name,
      inputSchema: z.object({}),
      execute: () => name,
    });
  const runtime = new AgentRuntime(
    defineAgent({
      name: 'clinician',
      model,
      instructions: [],
      sandbox: defineSandbox(new VirtualSandboxEnvironment()),
      tools: { readLabelSection: named('readLabelSection') },
      subagents: [
        defineAgent({
          name: 'pharmacist',
          description: 'Checks drug interactions',
          model,
          instructions: [],
          sandbox: defineSandbox(new VirtualSandboxEnvironment()),
          tools: { checkInteractions: named('checkInteractions') },
        }),
      ],
      plugins: [
        {
          name: 'evidence',
          create: () => ({
            tools: { search: named('search') },
            initialize: async () => ({ tools: { read: named('read') } }),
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

  const toolsOf = (agent: string) =>
    host.info.agents.find(({ name }) => name === agent)?.tools;
  assert.deepStrictEqual(
    {
      model: (model.doStreamCalls[0]?.tools ?? [])
        .map(({ name }) => name)
        .sort(),
      clinician: toolsOf('clinician'),
      pharmacist: toolsOf('pharmacist'),
    },
    {
      model: [
        'bash',
        'followup_task',
        'interrupt_agent',
        'list_agents',
        'read',
        'readFile',
        'readLabelSection',
        'search',
        'send_message',
        'spawn_agent',
        'wait_agent',
        'writeFile',
      ],
      clinician: [
        'bash',
        'followup_task',
        'interrupt_agent',
        'list_agents',
        'read',
        'readFile',
        'readLabelSection',
        'search',
        'send_message',
        'spawn_agent',
        'wait_agent',
        'writeFile',
      ],
      pharmacist: [
        'bash',
        'checkInteractions',
        'followup_task',
        'interrupt_agent',
        'list_agents',
        'read',
        'readFile',
        'search',
        'send_message',
        'spawn_agent',
        'wait_agent',
        'writeFile',
      ],
    },
  );
});
