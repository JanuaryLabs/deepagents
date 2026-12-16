import type {
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
} from '@ai-sdk/provider';
import { PGlite } from '@electric-sql/pglite';
import type { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';
import type { TextStreamPart, ToolSet } from 'ai';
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
    {
      type: 'text-delta',
      id: 'answer',
      delta: 'The dose is safe for this patient.',
    },
    { type: 'text-end', id: 'answer' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage,
    },
  ]),
});

const labelSource = <TOOLS extends ToolSet>() =>
  new TransformStream<TextStreamPart<TOOLS>, TextStreamPart<TOOLS>>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      if (chunk.type === 'tool-result' && chunk.toolName === 'search') {
        controller.enqueue({
          type: 'source',
          sourceType: 'url',
          id: 'label-1',
          url: 'https://example.org/label',
          title: 'Drug label',
        });
      }
    },
  });

const searchingAgent = (
  model: MockLanguageModelV4,
  transform = [labelSource],
) =>
  defineAgent({
    name: 'clinician',
    model,
    instructions: [],
    sandbox: defineSandbox(new VirtualSandboxEnvironment()),
    tools: {
      search: defineTool({
        description: 'Search drug labels',
        inputSchema: z.object({}),
        execute: () => 'label text',
      }),
    },
    transform,
  });

test('a declared stream transform turns a tool result into a source-url part of the stored message', async () => {
  const model: MockLanguageModelV4 = new MockLanguageModelV4({
    doStream: async () =>
      model.doStreamCalls.length === 1 ? callTools('search') : answer(),
  });
  const runtime = new AgentRuntime(searchingAgent(model));
  await using host = await runtime.initialize(stack);
  await host.work();
  const conversation = { chatId: 'question-1', userId: 'doctor-1' };

  const turn = await host.enqueue(conversation, userTurn('first', 'Dose?'));
  const chunks = await Array.fromAsync(turn.stream);
  const stored = await host.observe(conversation).engine.getMessages();

  const source = { url: 'https://example.org/label', title: 'Drug label' };
  assert.deepStrictEqual(
    {
      stream: chunks.flatMap((chunk) =>
        chunk.type === 'source-url'
          ? [{ url: chunk.url, title: chunk.title }]
          : [],
      ),
      stored: stored
        .flatMap((message) => message.parts)
        .flatMap((part) =>
          part.type === 'source-url'
            ? [{ url: part.url, title: part.title }]
            : [],
        ),
    },
    { stream: [source], stored: [source] },
  );
});

test('a declared stream transform sees the raw text and the answer still streams in several deltas', async () => {
  const model: MockLanguageModelV4 = new MockLanguageModelV4({
    doStream: async () =>
      model.doStreamCalls.length === 1 ? callTools('search') : answer(),
  });
  let seenByTransform = 0;
  const countDeltas = <TOOLS extends ToolSet>() =>
    new TransformStream<TextStreamPart<TOOLS>, TextStreamPart<TOOLS>>({
      transform(chunk, controller) {
        if (chunk.type === 'text-delta') seenByTransform += 1;
        controller.enqueue(chunk);
      },
    });
  const runtime = new AgentRuntime(
    searchingAgent(model, [labelSource, countDeltas]),
  );
  await using host = await runtime.initialize(stack);
  await host.work();
  const conversation = { chatId: 'question-1', userId: 'doctor-1' };

  const turn = await host.enqueue(conversation, userTurn('first', 'Dose?'));
  const deltas = (await Array.fromAsync(turn.stream)).flatMap((chunk) =>
    chunk.type === 'text-delta' ? [chunk.delta] : [],
  );

  assert.deepStrictEqual(
    {
      text: deltas.join(''),
      chunked: deltas.length > 1,
      seenByTransform,
    },
    {
      text: 'The dose is safe for this patient.',
      chunked: true,
      seenByTransform: 1,
    },
  );
});
