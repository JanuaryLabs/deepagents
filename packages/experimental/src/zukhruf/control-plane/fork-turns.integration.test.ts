import { test } from '@zukhruf/parameterized-test';
import type { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { type ToolSet, type UIMessage, isToolUIPart, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

import { InMemoryContextStore, SqliteStreamStore } from '@deepagents/context';
import {
  AgentRuntime,
  SqliteMailboxStore,
  defineAgent,
  defineStack,
} from '@deepagents/experimental/zukhruf';

import { buildSandbox } from '../../testing/build-sandbox.fixture.ts';
import { ControlledAgentStorage } from '../../testing/controlled-agent-storage.fixture.ts';
import { ControlledTurnQueue } from '../../testing/controlled-turn-queue.fixture.ts';
import {
  textResult,
  toolCallResult,
} from '../../testing/stream-results.fixture.ts';
import { streamsFor } from '../../testing/streams-for.fixture.ts';
import { userTurn } from '../../testing/user-turn.fixture.ts';

/** A database in memory that stores `declaration`, applied as a host applies it before a store opens. */
function installed(declaration: SqliteDeclaration): DatabaseSync {
  const database = open(':memory:');
  declaration.apply(database, { rows: 'keep' });
  return database;
}

function spawnResponse(forkTurns?: unknown) {
  return toolCallResult({
    toolCallId: 'spawn-worker',
    toolName: 'spawn_agent',
    input: JSON.stringify({
      agent_type: 'worker',
      task_name: 'delegated',
      message: 'child task',
      ...(forkTurns === undefined ? {} : { fork_turns: forkTurns }),
    }),
  });
}

function toolCallResponse(toolName: string, input: unknown = {}) {
  return toolCallResult({
    toolCallId: `call-${toolName}`,
    toolName,
    input: JSON.stringify(input),
  });
}

function textOf(messages: UIMessage[]): string {
  return messages
    .flatMap((message) =>
      message.parts.flatMap((part) =>
        part.type === 'text' ? [part.text] : [],
      ),
    )
    .join('\n');
}

async function spawnAfter(options: {
  history: Array<{ input: string; answer: string }>;
  forkTurns?: unknown;
  rootResponses?: Array<
    | ReturnType<typeof textResult>
    | ReturnType<typeof spawnResponse>
    | ReturnType<typeof toolCallResponse>
  >;
  tools?: ToolSet;
  expectSpawn?: boolean;
}) {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new ControlledTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  let rootCall = 0;
  const rootModel = new MockLanguageModelV4({
    doStream: async () => {
      const call = rootCall++;
      const scripted = options.rootResponses?.[call];
      if (options.rootResponses) {
        assert.ok(scripted, `missing scripted root response ${call}`);
        return scripted;
      }
      if (call < options.history.length) {
        return textResult(options.history[call].answer);
      }
      if (call === options.history.length) {
        return spawnResponse(options.forkTurns);
      }
      return textResult('spawn submitted');
    },
  });
  const childPrompts: unknown[] = [];
  const childModel = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      childPrompts.push(prompt);
      return textResult('child complete');
    },
  });
  const sandbox = buildSandbox();
  const worker = defineAgent({
    name: 'worker',
    model: childModel,
    sandbox,
    instructions: [],
  });
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: rootModel,
      sandbox,
      instructions: [],
      tools: options.tools,
      subagents: [worker],
    }),
  );
  const runtimeStack = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack);
  await using workerHandle = await runtime.work();
  void workerHandle;

  for (const [index, turn] of options.history.entries()) {
    await runtime.enqueue(
      { chatId: 'root-chat', userId: 'user-1' },
      userTurn(`history-${index}`, turn.input),
    );
    await queue.runNext();
  }
  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('spawn-turn', 'delegate current request'),
  );
  await queue.runNext();

  const parentHistory = await runtime
    .observe({ chatId: 'root-chat', userId: 'user-1' })
    .engine.getMessages();
  const childTurn = queue.turns[0];
  if (!childTurn) {
    assert.equal(options.expectSpawn, false, JSON.stringify(parentHistory));
    return {
      childPrompts,
      childChat: undefined,
      forkedHistory: [],
      parentHistory,
      tree: await store.listChats({ userId: 'user-1' }),
    };
  }
  assert.notEqual(options.expectSpawn, false);
  assert.ok(childTurn.kind === 'message', JSON.stringify(parentHistory));
  const conversation = { chatId: childTurn.chatId, userId: childTurn.userId };
  const childChat = await store.getChat(childTurn.chatId);
  const forkedHistory = await runtime
    .observe(conversation)
    .engine.getMessages();
  await queue.runNext();

  return {
    childPrompts,
    childChat,
    forkedHistory,
    parentHistory,
    tree: await store.listChats({ userId: 'user-1' }),
  };
}

test('spawn_agent without fork_turns forks the full parent history', async () => {
  const result = await spawnAfter({
    history: [
      { input: 'old question', answer: 'old answer' },
      { input: 'recent question', answer: 'recent answer' },
    ],
  });

  const history = textOf(result.forkedHistory);
  assert.match(history, /old question/);
  assert.match(history, /old answer/);
  assert.match(history, /recent question/);
  assert.match(history, /recent answer/);
  assert.match(history, /delegate current request/);
  assert.match(JSON.stringify(result.childChat?.metadata), /"forkTurns":"all"/);
});

test('spawn_agent fork_turns none starts the child with no parent history', async () => {
  const result = await spawnAfter({
    history: [{ input: 'private parent question', answer: 'private answer' }],
    forkTurns: 'none',
  });

  assert.deepEqual(result.forkedHistory, []);
  const prompt = JSON.stringify(result.childPrompts[0]);
  assert.doesNotMatch(prompt, /private parent question/);
  assert.doesNotMatch(prompt, /private answer/);
  assert.match(prompt, /child task/);
});

test('forked history keeps final assistant content without tool traffic', async () => {
  const result = await spawnAfter({
    history: [{ input: 'look up the private record', answer: '' }],
    rootResponses: [
      toolCallResponse('private_lookup'),
      textResult('public conclusion'),
      spawnResponse('all'),
      textResult('spawn submitted'),
    ],
    tools: {
      private_lookup: tool({
        inputSchema: z.object({}),
        execute: async () => 'private tool result',
      }),
    },
  });

  const history = JSON.stringify(result.forkedHistory);
  assert.match(history, /public conclusion/);
  assert.doesNotMatch(history, /private_lookup/);
  assert.doesNotMatch(history, /private tool result/);
});

void test.each(['2', 3, 'recent'], (forkTurns) =>
  test(`spawn_agent rejects fork_turns ${JSON.stringify(forkTurns)} before creating a child`, async () => {
    const result = await spawnAfter({
      history: [{ input: 'first question', answer: 'first answer' }],
      forkTurns,
      expectSpawn: false,
    });

    assert.equal(result.tree.length, 1);
    const spawn = result.parentHistory
      .flatMap((message) => message.parts)
      .filter(isToolUIPart)
      .find((part) => part.type === 'tool-spawn_agent');
    assert.ok(spawn?.state === 'output-error', JSON.stringify(spawn));
    assert.match(spawn.errorText, /fork_turns must be `none` or `all`/);
  }),
);
