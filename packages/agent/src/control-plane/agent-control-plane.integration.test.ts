import { PGlite } from '@electric-sql/pglite';
import { Latch, untilAborted } from '@zukhruf/async';
import type { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import { type UIMessage, isToolUIPart, simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PgBoss, fromPglite } from 'pg-boss';
import { z } from 'zod';

import {
  type AgentHost,
  AgentRuntime,
  type ConsumeContext,
  type ConsumeOptions,
  PgBossTurnQueue,
  TurnQueue,
  type TurnRef,
  defineAgent,
  defineStack,
  defineTool,
} from '@deepagents/agent';
import {
  InMemoryContextStore,
  SqliteStreamStore,
  isRecord,
} from '@deepagents/context';
import type { ConversationId } from '@deepagents/sessions';
import {
  type InterAgentCommunication,
  type MailboxEnqueueResult,
  MessageDeliveryModes,
  SqliteMailboxStore,
  Team,
  createInterAgentCommunication,
} from '@deepagents/team';

import { buildSandbox } from '../testing/build-sandbox.fixture.ts';
import { ControlledAgentStorage } from '../testing/controlled-agent-storage.fixture.ts';
import { ControlledTurnQueue } from '../testing/controlled-turn-queue.fixture.ts';
import {
  textResult,
  toolCallResult,
} from '../testing/stream-results.fixture.ts';
import { streamsFor } from '../testing/streams-for.fixture.ts';
import { usage } from '../testing/usage.fixture.ts';
import { userTurn } from '../testing/user-turn.fixture.ts';

/** A database in memory that stores `declaration`, applied as a host applies it before a store opens. */
function installed(declaration: SqliteDeclaration): DatabaseSync {
  const database = open(':memory:');
  declaration.apply(database, { rows: 'keep' });
  return database;
}

/** Conversation metadata as `AgentThread.toMetadata` and the history forker write it. */
const threadMetadataSchema = z.looseObject({
  zukhruf: z.looseObject({
    path: z.string(),
    parentChatId: z.string().nullable(),
    declarationName: z.string(),
    lastTurnId: z.string().optional(),
    historyFork: z
      .object({
        forkTurns: z.enum(['none', 'all']),
        parentChatId: z.string(),
        parentHeadMessageId: z.string().nullable(),
        sourceMessageIds: z.array(z.string()).optional(),
      })
      .optional(),
  }),
});

/** Message metadata the turn executor writes for delivered mail. */
const communicationMessageMetadataSchema = z.object({
  interAgentCommunication: z.looseObject({ content: z.string() }),
});

async function submitApprovals(
  runtime: AgentHost,
  conversation: ConversationId,
  decisions: ReadonlyMap<string, boolean>,
) {
  const head = (await runtime.observe(conversation).engine.getMessages()).at(
    -1,
  );
  assert.equal(head?.role, 'assistant');
  const message: UIMessage & { role: 'assistant' } = {
    ...head,
    role: 'assistant',
    parts: head.parts.map((part) => {
      if (!isToolUIPart(part) || part.state !== 'approval-requested') {
        return part;
      }
      const approved = decisions.get(part.toolCallId);
      return approved === undefined
        ? part
        : {
            ...part,
            state: 'approval-responded',
            approval: { ...part.approval, approved },
          };
    }),
  };
  return runtime.enqueue(conversation, {
    message,
    trigger: 'submit-message',
  });
}

class OrphaningTurnQueue extends ControlledTurnQueue {
  resumeCalls = 0;

  override async resumeParked(): Promise<void> {
    this.resumeCalls++;
  }

  async runNextFor(chatId: string): Promise<void> {
    const index = this.turns.findIndex((turn) => turn.chatId === chatId);
    assert.notEqual(index, -1, `expected a queued turn for ${chatId}`);
    const turn = this.turns.splice(index, 1).at(0);
    assert.ok(turn);
    await this.deliver(turn, this.consumer);
  }

  async retryOrphan(turn: TurnRef, error: string): Promise<void> {
    await this.consumer.options.onOrphaned(turn, error);
  }
}

class SharedTurnQueueState {
  readonly turns: TurnRef[] = [];
  readonly running = new Map<
    string,
    { turn: TurnRef; abort: AbortController; owner: symbol }
  >();
}

class SharedControlledTurnQueue extends TurnQueue {
  readonly #state: SharedTurnQueueState;
  readonly #owner = Symbol('shared-turn-queue-owner');
  readonly #consumers = new Set<{
    handler: (turn: TurnRef, context: ConsumeContext) => Promise<void>;
    options: ConsumeOptions;
  }>();

  constructor(state: SharedTurnQueueState) {
    super();
    this.#state = state;
  }

  override async push(turn: TurnRef) {
    this.#state.turns.push(turn);
  }

  override async consume(
    handler: (turn: TurnRef, context: ConsumeContext) => Promise<void>,
    options: ConsumeOptions,
  ): Promise<AsyncDisposable> {
    const consumer = { handler, options };
    this.#consumers.add(consumer);
    return {
      [Symbol.asyncDispose]: async () => {
        this.#consumers.delete(consumer);
      },
    };
  }

  override async resumeParked(): Promise<void> {}

  override async isLost(): Promise<boolean> {
    return false;
  }

  override async forget(): Promise<void> {
    throw new Error('this test never deletes a chat');
  }

  override async getTurnActivity(
    conversation: ConversationId,
  ): Promise<'idle' | 'queued' | 'running'> {
    const key = SharedControlledTurnQueue.#key(conversation);
    if (this.#state.running.has(key)) return 'running';
    return this.#state.turns.some(
      (turn) => SharedControlledTurnQueue.#key(turn) === key,
    )
      ? 'queued'
      : 'idle';
  }

  override async getCurrentTurn(
    conversation: ConversationId,
  ): Promise<TurnRef | undefined> {
    const key = SharedControlledTurnQueue.#key(conversation);
    return (
      this.#state.running.get(key)?.turn ??
      this.#state.turns.find(
        (turn) => SharedControlledTurnQueue.#key(turn) === key,
      )
    );
  }

  override async cancel(streamId: string): Promise<void> {
    for (const active of this.#state.running.values()) {
      if (active.owner === this.#owner && active.turn.streamId === streamId) {
        active.abort.abort();
      }
    }
    const remaining = this.#state.turns.filter(
      (turn) => turn.streamId !== streamId,
    );
    this.#state.turns.splice(0, this.#state.turns.length, ...remaining);
  }

  async runNextFor(chatId: string): Promise<void> {
    const index = this.#state.turns.findIndex((turn) => turn.chatId === chatId);
    assert.notEqual(index, -1, `expected a queued turn for ${chatId}`);
    const turn = this.#state.turns.splice(index, 1).at(0);
    assert.ok(turn);
    const consumer = [...this.#consumers].at(0);
    assert.ok(consumer, 'expected a running worker');

    const key = SharedControlledTurnQueue.#key(turn);
    const abort = new AbortController();
    this.#state.running.set(key, { turn, abort, owner: this.#owner });
    try {
      await consumer.handler(turn, {
        signal: abort.signal,
        park: async () => {
          throw new Error('turn unexpectedly parked');
        },
      });
    } catch (error) {
      await consumer.options.onOrphaned(
        turn,
        Error.isError(error) ? error.message : String(error),
      );
    } finally {
      this.#state.running.delete(key);
    }
    await consumer.options.onSettled(turn);
  }

  static #key(conversation: ConversationId): string {
    return JSON.stringify([conversation.chatId, conversation.userId]);
  }
}

class FailFirstMailboxEnqueueStore extends SqliteMailboxStore {
  readonly #faults = [new Error('simulated completion mailbox failure')];

  override async enqueue(
    communication: InterAgentCommunication,
  ): Promise<MailboxEnqueueResult> {
    const fault = this.#faults.shift();
    if (fault) throw fault;
    return super.enqueue(communication);
  }
}

class FailTwiceMailboxEnqueueStore extends SqliteMailboxStore {
  readonly #faults = [
    new Error('simulated repeated completion mailbox failure'),
    new Error('simulated repeated completion mailbox failure'),
  ];

  override async enqueue(
    communication: InterAgentCommunication,
  ): Promise<MailboxEnqueueResult> {
    const fault = this.#faults.shift();
    if (fault) throw fault;
    return super.enqueue(communication);
  }
}

class DelayedStaleLatestTurnStore extends InMemoryContextStore {
  readonly staleWriteStarted = new Latch();
  readonly #releaseStaleWrite = new Latch();
  readonly #armed: string[] = [];

  arm(staleTurnId: string): void {
    this.#armed.push(staleTurnId);
  }

  release(): void {
    this.#releaseStaleWrite.open();
  }

  override async updateChat(
    chatId: string,
    update: Parameters<InMemoryContextStore['updateChat']>[1],
  ) {
    await this.#pauseIfStale();
    return super.updateChat(chatId, update);
  }

  async #pauseIfStale() {
    const armed = this.#armed.shift();
    if (armed === undefined) return;
    this.staleWriteStarted.open();
    await this.#releaseStaleWrite.wait();
  }
}

class FailFirstMailboxBeginStore extends SqliteMailboxStore {
  readonly #faults = [new Error('simulated mailbox setup failure')];

  override async beginTurn(
    recipient: ConversationId,
    turnId: string,
  ): Promise<void> {
    const fault = this.#faults.shift();
    if (fault) throw fault;
    return super.beginTurn(recipient, turnId);
  }
}

class CommitThenFailFirstMailboxStore extends SqliteMailboxStore {
  readonly #faults = [new Error('simulated crash after mailbox commit')];

  override async enqueue(
    communication: InterAgentCommunication,
  ): Promise<MailboxEnqueueResult> {
    const result = await super.enqueue(communication);
    const fault = this.#faults.shift();
    if (fault) throw fault;
    return result;
  }
}

class WaitObservedMailboxStore extends SqliteMailboxStore {
  readonly pendingChecked = new Latch();

  override async hasPending(recipient: ConversationId): Promise<boolean> {
    this.pendingChecked.open();
    return super.hasPending(recipient);
  }
}

function textModel(text: string, calls: unknown[]) {
  return new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      calls.push(prompt);
      return textResult(text);
    },
  });
}

async function createAgentChats(
  store: InMemoryContextStore,
  chats: Array<{
    id: string;
    path: string;
    parentChatId: string | null;
    declarationName: string;
  }>,
): Promise<void> {
  for (const chat of chats) {
    await store.createChat({
      id: chat.id,
      userId: 'user-1',
      metadata: {
        zukhrufTreeId: 'root-chat',
        zukhruf: {
          path: chat.path,
          parentChatId: chat.parentChatId,
          declarationName: chat.declarationName,
        },
      },
    });
  }
}

function toolCallResponse(
  toolName: string,
  toolCallId: string,
  input: Record<string, unknown>,
) {
  return toolCallResult({ toolCallId, toolName, input: JSON.stringify(input) });
}

function listAgentsModel(capturedPrompts: unknown[]) {
  let calls = 0;
  return new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      calls++;
      if (calls === 1) {
        return toolCallResponse('list_agents', 'list-terminal-status', {});
      }
      capturedPrompts.push(prompt);
      return textResult('terminal status listed');
    },
  });
}

test('worker dispatches a child chat to the declaration named by its metadata', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const rootCalls: unknown[] = [];
  const childCalls: unknown[] = [];
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: textModel('child reply', childCalls),
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: textModel('root reply', rootCalls),
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  const runtimeSetup = new AgentRuntime(root);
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

  await store.createChat({
    id: 'root-chat',
    userId: 'user-1',
    metadata: {
      zukhrufTreeId: 'root-chat',
      zukhruf: {
        path: '/root',
        parentChatId: null,
        declarationName: 'root',
      },
    },
  });
  await store.createChat({
    id: 'child-chat',
    userId: 'user-1',
    metadata: {
      zukhrufTreeId: 'root-chat',
      zukhruf: {
        path: '/root/researcher',
        parentChatId: 'root-chat',
        declarationName: 'researcher',
      },
    },
  });

  await runtime.enqueue(
    { chatId: 'child-chat', userId: 'user-1' },
    userTurn('child-turn', 'research this'),
  );
  await using _worker = await runtime.work();
  await queue.runNext();

  assert.equal(rootCalls.length, 0);
  assert.equal(childCalls.length, 1);
  const head = (
    await runtime
      .observe({
        chatId: 'child-chat',
        userId: 'user-1',
      })
      .engine.getMessages()
  ).at(-1);
  assert.equal(head?.role, 'assistant');
  assert.equal(
    head.parts.find((part) => part.type === 'text')?.text,
    'child reply',
  );
});

test('a terminal duplicate cannot replace a newer latest turn', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });
  const modelCalls: unknown[] = [];
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: textModel('done', modelCalls),
      sandbox: buildSandbox(),
      instructions: [],
    }),
  );
  const runtimeStack2 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack2);
  const conversation = { chatId: 'root-chat', userId: 'user-1' };
  const first = await runtime.enqueue(
    conversation,
    userTurn('caller-turn-a', 'first'),
  );
  // The queue delivers at least once: the first turn's job comes back below.
  const firstJob = queue.turns.at(0);
  assert.ok(firstJob);
  await using _worker = await runtime.work();
  await queue.runNext();
  const second = await runtime.enqueue(
    conversation,
    userTurn('caller-turn-b', 'second'),
  );
  await queue.runNext();
  const duplicate = await runtime.enqueue(
    conversation,
    userTurn('caller-turn-a', 'first'),
  );
  assert.equal(duplicate.id, first.id);
  queue.turns.push(firstJob);
  await queue.runNext();

  const chat = await store.getChat(conversation.chatId);
  const metadata = threadMetadataSchema.parse(chat?.metadata);
  assert.equal(metadata.zukhruf.lastTurnId, second.id);
  assert.equal(modelCalls.length, 2);
});

test('spawn_agent queues an independent child turn and returns before it runs', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  let rootCalls = 0;
  let promptAfterSpawn: unknown;
  const rootModel = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      rootCalls++;
      if (rootCalls === 1) {
        return toolCallResult({
          toolCallId: 'spawn-1',
          toolName: 'spawn_agent',
          input: JSON.stringify({
            agent_type: ' researcher ',
            task_name: ' market_research ',
            message: 'Research the market',
            fork_turns: 'all',
          }),
        });
      }
      promptAfterSpawn = prompt;
      return textResult('parent continues');
    },
  });
  const childCalls: unknown[] = [];
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: textModel('research complete', childCalls),
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: rootModel,
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack3 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack3);

  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('root-turn', 'Delegate this research'),
  );
  await using _worker = await runtime.work();
  await queue.runNext();

  assert.equal(rootCalls, 2);
  assert.equal(childCalls.length, 0);
  assert.equal(queue.turns.length, 1);
  const childTurn = queue.turns.at(0);
  assert.ok(childTurn);
  assert.strictEqual(childTurn.kind, 'message');
  assert.notEqual(childTurn.chatId, 'root-chat');
  assert.equal(childTurn.userId, 'user-1');
  assert.deepEqual(childTurn.message.parts, [
    { type: 'text', text: 'Research the market' },
  ]);
  assert.match(JSON.stringify(promptAfterSpawn), /\/root\/market_research/);

  const childChat = await store.getChat(childTurn.chatId);
  assert.equal(childChat?.metadata?.zukhrufTreeId, 'root-chat');
  const childMetadata = threadMetadataSchema.parse(childChat.metadata).zukhruf;
  assert.equal(childMetadata.path, '/root/market_research');
  assert.equal(childMetadata.parentChatId, 'root-chat');
  assert.equal(childMetadata.declarationName, 'researcher');
  assert.equal(childMetadata.historyFork?.forkTurns, 'all');
  assert.equal(childMetadata.historyFork.parentChatId, 'root-chat');
  assert.equal(typeof childMetadata.historyFork.parentHeadMessageId, 'string');
  assert.equal(childMetadata.historyFork.sourceMessageIds?.length, 1);

  await queue.runNext();
  assert.equal(childCalls.length, 1);
});

test('a completed child queues its final answer to the parent without waking it', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: textModel('research complete', []),
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: textModel('root reply', []),
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack4 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack4);

  await store.createChat({
    id: 'root-chat',
    userId: 'user-1',
    metadata: {
      zukhrufTreeId: 'root-chat',
      zukhruf: {
        path: '/root',
        parentChatId: null,
        declarationName: 'root',
      },
    },
  });
  await store.createChat({
    id: 'child-chat',
    userId: 'user-1',
    metadata: {
      zukhrufTreeId: 'root-chat',
      zukhruf: {
        path: '/root/research',
        parentChatId: 'root-chat',
        declarationName: 'researcher',
      },
    },
  });

  await runtime.enqueue(
    { chatId: 'child-chat', userId: 'user-1' },
    userTurn('child-turn', 'Research this'),
  );
  await using _worker = await runtime.work();
  await queue.runNext();

  assert.equal(queue.turns.length, 0, 'completion is queue-only');
  const completion = (
    await mailboxStore.drain({ chatId: 'root-chat', userId: 'user-1' })
  ).at(0);
  assert.ok(completion);
  assert.equal(completion.type, 'FINAL_ANSWER');
  assert.equal(completion.author.chatId, 'child-chat');
  assert.equal(completion.recipient.chatId, 'root-chat');
  assert.equal(completion.content, 'research complete');
  assert.equal(completion.triggerTurn, false);
});

/** The real queue over a Postgres in this process, and the errors its pg-boss reported. */
async function pgBossQueue(resources: AsyncDisposableStack) {
  const pglite = resources.adopt(new PGlite(), (database) => database.close());
  const boss = resources.adopt(
    new PgBoss({ db: fromPglite(pglite), backend: 'pglite' }),
    (started) => started.stop({ graceful: false }),
  );
  const bossErrors: unknown[] = [];
  boss.on('error', (error) => void bossErrors.push(error));
  await boss.start();
  const queue = await PgBossTurnQueue.create(boss, {
    pollingIntervalSeconds: 0.5,
    schema: 'pgboss',
  });
  return { queue, bossErrors };
}

test('a child that gets mail inside its turn sends its parent the text of the whole turn, and the fallback only when the turn has no text', async (t) => {
  const store = new InMemoryContextStore();
  await using resources = new AsyncDisposableStack();
  const streamStoreDatabase = resources.adopt(
    installed(SqliteStreamStore.declaration),
    (database) => {
      database.close();
    },
  );
  const mailboxStoreDatabase = resources.adopt(
    installed(SqliteMailboxStore.declaration),
    (database) => {
      database.close();
    },
  );
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const { queue, bossErrors } = await pgBossQueue(resources);

  const parent = { chatId: 'root-chat', userId: 'user-1' };
  const child = { chatId: 'child-chat', userId: 'user-1' };
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: new MockLanguageModelV4({
      doStream: [
        toolCallResponse('search', 'search-1', {}),
        textResult('the sources agree'),
        {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'text-1' },
              { type: 'text-delta', id: 'text-1', delta: 'searching again' },
              { type: 'text-end', id: 'text-1' },
              {
                type: 'tool-call',
                toolCallId: 'search-2',
                toolName: 'search',
                input: '{}',
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: '' },
                usage,
              },
            ],
          }),
        },
        textResult('the sources still agree'),
        toolCallResponse('search', 'search-3', {}),
        textResult(''),
      ],
    }),
    sandbox,
    instructions: [],
    tools: {
      search: defineTool({
        description: 'Search the sources',
        inputSchema: z.object({}),
        execute: async () => {
          await runtime.deliver(
            createInterAgentCommunication({
              author: parent,
              recipient: child,
              content: 'one more fact',
            }),
            MessageDeliveryModes.QueueOnly,
          );
          return 'searched';
        },
      }),
    },
  });
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: textModel('root reply', []),
      sandbox,
      instructions: [],
      subagents: [researcher],
    }),
  );
  const stack = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(new SqliteStreamStore(streamStoreDatabase)),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime: AgentHost = await runtimeSetup.initialize(stack);
  await createAgentChats(store, [
    {
      id: parent.chatId,
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: child.chatId,
      path: '/root/research',
      parentChatId: parent.chatId,
      declarationName: 'researcher',
    },
  ]);
  await using _worker = await runtime.work();

  await runtime.enqueue(child, userTurn('answers', 'Research this'));
  await runtime.enqueue(child, userTurn('two-parts', 'Research it again'));
  await runtime.enqueue(child, userTurn('no-text', 'Research it silently'));
  const received: Array<{ type: string; content: string }> = [];
  await waitFor(
    async () => {
      for (const { type, content } of await mailboxStore.drain(parent)) {
        received.push({ type, content });
      }
      assert.equal(received.length, 3);
    },
    { signal: t.signal },
  );

  assert.deepStrictEqual(received, [
    { type: 'FINAL_ANSWER', content: 'the sources agree' },
    {
      type: 'FINAL_ANSWER',
      content: 'searching again\nthe sources still agree',
    },
    {
      type: 'FINAL_ANSWER',
      content: 'Agent completed without a text response.',
    },
  ]);
  const chain = await runtime.observe(child).engine.getMessages();
  assert.equal(
    chain.filter(({ role }) => role === 'assistant').length,
    6,
    'the mail split each turn into two assistant messages',
  );
  assert.deepStrictEqual(bossErrors, []);
});

test('a child that pauses for an approval after mail split its turn sends its parent no final answer', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new ControlledTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const parent = { chatId: 'root-chat', userId: 'user-1' };
  const child = { chatId: 'child-chat', userId: 'user-1' };
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: new MockLanguageModelV4({
      doStream: [
        toolCallResponse('search', 'search-1', {}),
        toolCallResponse('publish', 'publish-1', {}),
      ],
    }),
    sandbox,
    instructions: [],
    toolApproval: { publish: 'user-approval' },
    tools: {
      search: defineTool({
        description: 'Search the sources',
        inputSchema: z.object({}),
        execute: async () => {
          await runtime.deliver(
            createInterAgentCommunication({
              author: parent,
              recipient: child,
              content: 'one more fact',
            }),
            MessageDeliveryModes.QueueOnly,
          );
          return 'searched';
        },
      }),
      publish: defineTool({
        description: 'Publish the report',
        inputSchema: z.object({}),
        execute: async () => 'published',
      }),
    },
  });
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: textModel('root reply', []),
      sandbox,
      instructions: [],
      subagents: [researcher],
    }),
  );
  const stack = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(new SqliteStreamStore(streamStoreDatabase)),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime: AgentHost = await runtimeSetup.initialize(stack);
  await createAgentChats(store, [
    {
      id: parent.chatId,
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: child.chatId,
      path: '/root/research',
      parentChatId: parent.chatId,
      declarationName: 'researcher',
    },
  ]);
  await using _worker = await runtime.work();

  await runtime.enqueue(child, userTurn('publishes', 'Research and publish'));
  await queue.runNext();

  const head = (await runtime.observe(child).engine.getMessages()).at(-1);
  assert.equal(
    head?.parts.find(isToolUIPart)?.state,
    'approval-requested',
    'the approval is asked for after the mail',
  );
  assert.deepStrictEqual(await mailboxStore.drain(parent), []);
});

/**
 * An idle child whose sandbox opens only when `sandboxReady` does, beside a
 * root whose first turn calls `followup_task` on it, so mail can reach the
 * child after its wake turn took the follow-up and before its first model call.
 */
async function rootThatFollowsUp(
  resources: AsyncDisposableStack,
  queue: TurnQueue,
  researcher: Pick<
    Parameters<typeof defineAgent>[0],
    'model' | 'tools' | 'toolApproval'
  >,
) {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = resources.adopt(
    installed(SqliteStreamStore.declaration),
    (database) => {
      database.close();
    },
  );
  const mailboxStoreDatabase = resources.adopt(
    installed(SqliteMailboxStore.declaration),
    (database) => {
      database.close();
    },
  );
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const root = { chatId: 'root-chat', userId: 'user-1' };
  const child = { chatId: 'child-chat', userId: 'user-1' };
  const sandbox = buildSandbox();
  const sandboxOpening = new Latch();
  const sandboxReady = new Latch();
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: new MockLanguageModelV4({
        doStream: [
          toolCallResponse('followup_task', 'followup-1', {
            target: '/root/research',
            message: 'Check the sources',
          }),
          textResult('delegated'),
        ],
      }),
      sandbox,
      instructions: [],
      subagents: [
        defineAgent({
          ...researcher,
          name: 'researcher',
          sandbox: {
            ...sandbox,
            open: async (chat) => {
              sandboxOpening.open();
              await sandboxReady.wait();
              return sandbox.open(chat);
            },
          },
          instructions: [],
        }),
      ],
    }),
  );
  const runtime: AgentHost = await runtimeSetup.initialize(
    defineStack(async () => ({
      storage: new ControlledAgentStorage({
        store,
        streams: streamsFor(new SqliteStreamStore(streamStoreDatabase)),
        mailboxStore,
        queue,
      }),
      clock: globalThis,
    })),
  );
  await createAgentChats(store, [
    {
      id: root.chatId,
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: child.chatId,
      path: '/root/research',
      parentChatId: root.chatId,
      declarationName: 'researcher',
    },
  ]);
  resources.use(await runtime.work());
  resources.defer(() => {
    sandboxReady.open();
  });
  return {
    runtime,
    store,
    mailboxStore,
    root,
    child,
    /** Sends the child mail while its follow-up turn waits for its sandbox, then lets the sandbox open. */
    mailBeforeFirstModelCall: async () => {
      await sandboxOpening.wait();
      await runtime.deliver(
        createInterAgentCommunication({
          author: root,
          recipient: child,
          content: 'one more fact',
        }),
        MessageDeliveryModes.QueueOnly,
      );
      sandboxReady.open();
    },
  };
}

test('a child whose follow-up turn gets mail before its first model call sends its parent the real answer', async (t) => {
  await using resources = new AsyncDisposableStack();
  const { queue, bossErrors } = await pgBossQueue(resources);
  const { runtime, mailboxStore, root, mailBeforeFirstModelCall } =
    await rootThatFollowsUp(resources, queue, {
      model: textModel('the sources agree', []),
    });

  const { stream } = await runtime.enqueue(
    root,
    userTurn('delegate', 'Delegate the check'),
  );
  await stream.pipeTo(new WritableStream(), { signal: t.signal });
  await mailBeforeFirstModelCall();
  const received: Array<{ type: string; content: string }> = [];
  await waitFor(
    async () => {
      for (const { type, content } of await mailboxStore.drain(root)) {
        received.push({ type, content });
      }
      assert.equal(received.length, 1);
    },
    { signal: t.signal },
  );

  assert.deepStrictEqual(received, [
    { type: 'FINAL_ANSWER', content: 'the sources agree' },
  ]);
  assert.deepStrictEqual(bossErrors, []);
});

test('the session read of a child whose follow-up turn got mail before its first model call lists that turn with its answer', async (t) => {
  await using resources = new AsyncDisposableStack();
  const { queue, bossErrors } = await pgBossQueue(resources);
  const { runtime, store, root, child, mailBeforeFirstModelCall } =
    await rootThatFollowsUp(resources, queue, {
      model: textModel('the sources agree', []),
    });

  const { stream } = await runtime.enqueue(
    root,
    userTurn('delegate', 'Delegate the check'),
  );
  await stream.pipeTo(new WritableStream(), { signal: t.signal });
  await mailBeforeFirstModelCall();
  await waitFor(
    async () => {
      assert.deepStrictEqual(
        await runtime.observe(child).conversationStatus(),
        { type: 'idle' },
      );
    },
    { signal: t.signal },
  );

  const answer = (await runtime.observe(child).engine.getMessages()).at(-1);
  assert.ok(answer);
  const { lastTurnId } = threadMetadataSchema.parse(
    (await store.getChat(child.chatId))?.metadata,
  ).zukhruf;
  assert.notEqual(answer.id, lastTurnId, 'the mail split the turn');
  assert.deepStrictEqual(await runtime.observe(child).read(), {
    messages: [
      {
        id: answer.id,
        role: 'assistant',
        metadata: answer.metadata,
        parts: [
          { type: 'step-start' },
          { type: 'text', text: 'the sources agree', state: 'done' },
        ],
      },
    ],
    turns: [
      { turnId: lastTurnId, status: 'completed', messageIds: [answer.id] },
    ],
    status: { type: 'idle' },
  });
  assert.deepStrictEqual(bossErrors, []);
});

test('a child whose follow-up turn got mail before its first model call and pauses for an approval sends its parent no final answer', async () => {
  await using resources = new AsyncDisposableStack();
  const queue = new ControlledTurnQueue();
  const { runtime, mailboxStore, root, child, mailBeforeFirstModelCall } =
    await rootThatFollowsUp(resources, queue, {
      model: new MockLanguageModelV4({
        doStream: [toolCallResponse('publish', 'publish-1', {})],
      }),
      toolApproval: { publish: 'user-approval' },
      tools: {
        publish: defineTool({
          description: 'Publish the report',
          inputSchema: z.object({}),
          execute: async () => 'published',
        }),
      },
    });

  await runtime.enqueue(root, userTurn('delegate', 'Delegate the check'));
  await queue.runNext();
  await Promise.all([queue.runNext(), mailBeforeFirstModelCall()]);

  const head = (await runtime.observe(child).engine.getMessages()).at(-1);
  assert.equal(
    head?.parts.find(isToolUIPart)?.state,
    'approval-requested',
    'the approval is asked for after the mail',
  );
  assert.deepStrictEqual(await mailboxStore.drain(root), []);
});

test('an approval-paused child sends one final answer only after continuation', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  let childCalls = 0;
  let rootCalls = 0;
  let listedPrompt: unknown;
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: new MockLanguageModelV4({
      doStream: async () => {
        childCalls++;
        return childCalls === 1
          ? toolCallResponse('publish', 'publish-report', {
              report: 'research complete',
            })
          : textResult('published research complete');
      },
    }),
    sandbox,
    instructions: [],
    toolApproval: { publish: 'user-approval' },
    tools: {
      publish: defineTool({
        description: 'Publish the completed report',
        inputSchema: z.object({ report: z.string() }),
        execute: async ({ report }) => report,
      }),
    },
  });
  const rootModel = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      rootCalls++;
      if (rootCalls === 1) {
        return toolCallResponse('list_agents', 'list-paused-child', {});
      }
      listedPrompt = prompt;
      return textResult('listed paused child');
    },
  });
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: rootModel,
      sandbox,
      instructions: [],
      subagents: [researcher],
    }),
  );
  const runtimeStack5 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack5);
  await createAgentChats(store, [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'paused-child-chat',
      path: '/root/research',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
  ]);

  await runtime.enqueue(
    { chatId: 'paused-child-chat', userId: 'user-1' },
    userTurn('paused-child-turn', 'Research and publish'),
  );
  await using _worker = await runtime.work();
  await queue.runNext();

  assert.deepStrictEqual(
    await mailboxStore.drain({ chatId: 'root-chat', userId: 'user-1' }),
    [],
    'an approval pause is not terminal delivery',
  );
  const paused = (
    await runtime
      .observe({ chatId: 'paused-child-chat', userId: 'user-1' })
      .engine.getMessages()
  ).at(-1);
  assert.ok(paused);
  const toolPart = paused.parts.find(isToolUIPart);
  assert.equal(toolPart?.state, 'approval-requested');

  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('list-paused-turn', 'List the agents'),
  );
  await queue.runNext();
  assert.match(JSON.stringify(listedPrompt), /"agent_status":"running"/);
  assert.doesNotMatch(JSON.stringify(listedPrompt), /waiting_approval/);

  await submitApprovals(
    runtime,
    { chatId: 'paused-child-chat', userId: 'user-1' },
    new Map([['publish-report', true]]),
  );
  await queue.runNext();
  const completions = await mailboxStore.drain({
    chatId: 'root-chat',
    userId: 'user-1',
  });
  assert.equal(completions.length, 1);
  assert.equal(completions[0]?.type, 'FINAL_ANSWER');
  assert.equal(completions[0]?.content, 'published research complete');
});

test('a failed approval continuation reports failure instead of remaining paused', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  let sandboxCalls = 0;
  const virtual = buildSandbox();
  let researcherCalls = 0;
  const listedPrompts: unknown[] = [];
  const researcher = defineAgent({
    name: 'researcher',
    model: new MockLanguageModelV4({
      doStream: async () => {
        researcherCalls++;
        return researcherCalls === 1
          ? toolCallResponse('publish', 'failed-publish', {
              report: 'research complete',
            })
          : textResult('recovered after failed continuation');
      },
    }),
    sandbox: {
      environment: virtual.environment,
      open: async (chat) => {
        sandboxCalls++;
        if (sandboxCalls === 2) {
          throw new Error('continuation sandbox exploded');
        }
        return virtual.open(chat);
      },
    },
    instructions: [],
    toolApproval: { publish: 'user-approval' },
    tools: {
      publish: defineTool({
        description: 'Publish the completed report',
        inputSchema: z.object({ report: z.string() }),
        execute: async ({ report }) => report,
      }),
    },
  });
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: listAgentsModel(listedPrompts),
      sandbox: buildSandbox(),
      instructions: [],
      subagents: [researcher],
    }),
  );
  const runtimeStack6 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const paused = await runtimeSetup.initialize(runtimeStack6);
  await createAgentChats(store, [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'failed-continuation-child',
      path: '/root/research',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
  ]);

  const childConversation = {
    chatId: 'failed-continuation-child',
    userId: 'user-1',
  };
  const initial = await paused.enqueue(
    childConversation,
    userTurn('failed-continuation-turn', 'Research and publish'),
  );
  {
    await using _pausedWorker = await paused.work();
    await queue.runNext();
  }
  // The approval reaches a new host, as after a restart. The host that ran the
  // paused turn held its sandbox; the new one holds none, so the continuation
  // acquires one.
  await paused[Symbol.asyncDispose]();
  const runtime = await runtimeSetup.initialize(runtimeStack6);
  await using _worker = await runtime.work();
  await submitApprovals(
    runtime,
    childConversation,
    new Map([['failed-publish', true]]),
  );
  const resumesBeforeFailure = queue.resumeCalls;
  await queue.runNext();

  assert.equal(await streamStore.getStreamStatus(initial.id), 'failed');
  assert.ok(queue.resumeCalls > resumesBeforeFailure);
  const failedMessage = (
    await runtime.observe(childConversation).engine.getMessages()
  ).find((message) => message.id === initial.id);
  assert.equal(failedMessage?.parts.find(isToolUIPart)?.state, 'output-error');
  const notifications = await mailboxStore.drain({
    chatId: 'root-chat',
    userId: 'user-1',
  });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.type, 'FINAL_ANSWER');
  assert.equal(
    notifications[0]?.content,
    'Agent failed: continuation sandbox exploded',
  );

  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('list-failed-continuation', 'Inspect failed agents'),
  );
  await queue.runNext();
  assert.match(
    JSON.stringify(listedPrompts[0]),
    /"agent_status":\{"errored":"continuation sandbox exploded"\}/,
  );
  assert.doesNotMatch(JSON.stringify(listedPrompts[0]), /waiting_approval/);

  const recovery = await runtime.enqueue(
    childConversation,
    userTurn(
      'recover-after-failed-continuation',
      'Continue with a new request',
    ),
  );
  await queue.runNext();
  assert.equal(await streamStore.getStreamStatus(recovery.id), 'completed');
  assert.equal(researcherCalls, 2);
});

test('a cancelled approval continuation clears the gate and revives parked turns', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  const continuationSandboxStarted: PromiseWithResolvers<void> =
    Promise.withResolvers();
  const releaseContinuationSandbox: PromiseWithResolvers<void> =
    Promise.withResolvers();
  let sandboxCalls = 0;
  const virtual = buildSandbox();
  let modelCalls = 0;
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: new MockLanguageModelV4({
        doStream: async () => {
          modelCalls++;
          return modelCalls === 1
            ? toolCallResponse('publish', 'cancelled-publish', {
                report: 'ready',
              })
            : textResult('new ask recovered');
        },
      }),
      sandbox: {
        environment: virtual.environment,
        open: async (chat) => {
          sandboxCalls++;
          if (sandboxCalls === 2) {
            continuationSandboxStarted.resolve();
            await releaseContinuationSandbox.promise;
          }
          return virtual.open(chat);
        },
      },
      instructions: [],
      toolApproval: { publish: 'user-approval' },
      tools: {
        publish: defineTool({
          description: 'Publish a report',
          inputSchema: z.object({ report: z.string() }),
          execute: async ({ report }) => report,
        }),
      },
    }),
  );
  const runtimeStack7 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const paused = await runtimeSetup.initialize(runtimeStack7);
  const conversation = { chatId: 'cancelled-continuation', userId: 'user-1' };
  const initial = await paused.enqueue(
    conversation,
    userTurn('cancelled-continuation-turn', 'publish after approval'),
  );
  {
    await using _pausedWorker = await paused.work();
    await queue.runNext();
  }
  // The approval reaches a new host, as after a restart. The host that ran the
  // paused turn held its sandbox; the new one holds none, so the continuation
  // acquires one.
  await paused[Symbol.asyncDispose]();
  const runtime = await runtimeSetup.initialize(runtimeStack7);
  await using _worker = await runtime.work();
  await submitApprovals(
    runtime,
    conversation,
    new Map([['cancelled-publish', true]]),
  );
  const resumesBeforeCancellation = queue.resumeCalls;
  const continuation = queue.runNext();
  await continuationSandboxStarted.promise;

  await runtime.observe(conversation).cancel(initial.id);
  releaseContinuationSandbox.resolve();
  await continuation;

  const cancelledMessage = (
    await runtime.observe(conversation).engine.getMessages()
  ).find((message) => message.id === initial.id);
  assert.equal(
    cancelledMessage?.parts.find(isToolUIPart)?.state,
    'output-error',
  );
  assert.ok(queue.resumeCalls > resumesBeforeCancellation);

  const recovery = await runtime.enqueue(
    conversation,
    userTurn('after-cancelled-continuation', 'start a fresh ask'),
  );
  await queue.runNext();
  assert.equal(await streamStore.getStreamStatus(recovery.id), 'completed');
  assert.equal(modelCalls, 2);
});

test('failed continuation preserves denied sibling semantics', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  let sandboxCalls = 0;
  const virtual = buildSandbox();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });
  const inputSchema = z.object({ report: z.string() });
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: new MockLanguageModelV4({
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallId: 'approved-sibling',
                toolName: 'publish',
                input: JSON.stringify({ report: 'publish' }),
              },
              {
                type: 'tool-call',
                toolCallId: 'denied-sibling',
                toolName: 'archive',
                input: JSON.stringify({ report: 'archive' }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: '' },
                usage,
              },
            ],
          }),
        }),
      }),
      sandbox: {
        environment: virtual.environment,
        open: async (chat) => {
          sandboxCalls++;
          if (sandboxCalls === 2)
            throw new Error('sibling continuation failed');
          return virtual.open(chat);
        },
      },
      instructions: [],
      toolApproval: { publish: 'user-approval', archive: 'user-approval' },
      tools: {
        publish: defineTool({
          description: 'Publish',
          inputSchema,
          execute: async ({ report }) => report,
        }),
        archive: defineTool({
          description: 'Archive',
          inputSchema,
          execute: async ({ report }) => report,
        }),
      },
    }),
  );
  const runtimeStack8 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const paused = await runtimeSetup.initialize(runtimeStack8);
  const conversation = { chatId: 'failed-siblings', userId: 'user-1' };
  const initial = await paused.enqueue(
    conversation,
    userTurn('failed-sibling-turn', 'run both tools'),
  );
  {
    await using _pausedWorker = await paused.work();
    await queue.runNext();
  }
  // The approval reaches a new host, as after a restart. The host that ran the
  // paused turn held its sandbox; the new one holds none, so the continuation
  // acquires one.
  await paused[Symbol.asyncDispose]();
  const runtime = await runtimeSetup.initialize(runtimeStack8);
  await using _worker = await runtime.work();
  await submitApprovals(
    runtime,
    conversation,
    new Map([
      ['approved-sibling', true],
      ['denied-sibling', false],
    ]),
  );
  await queue.runNext();

  const message = (
    await runtime.observe(conversation).engine.getMessages()
  ).find((candidate) => candidate.id === initial.id);
  assert.deepStrictEqual(
    message?.parts.filter(isToolUIPart).map((part) => part.state),
    ['output-error', 'output-denied'],
  );
});

test('a terminal child completion survives a transient parent-mailbox failure', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(
    FailFirstMailboxEnqueueStore.declaration,
  );
  const mailboxStore = new FailFirstMailboxEnqueueStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: textModel('durable result', []),
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: textModel('root reply', []),
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack9 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack9);

  await store.createChat({
    id: 'root-chat',
    userId: 'user-1',
    metadata: {
      zukhrufTreeId: 'root-chat',
      zukhruf: {
        path: '/root',
        parentChatId: null,
        declarationName: 'root',
      },
    },
  });
  await store.createChat({
    id: 'child-chat',
    userId: 'user-1',
    metadata: {
      zukhrufTreeId: 'root-chat',
      zukhruf: {
        path: '/root/research',
        parentChatId: 'root-chat',
        declarationName: 'researcher',
      },
    },
  });

  const childTurn = await runtime.enqueue(
    { chatId: 'child-chat', userId: 'user-1' },
    userTurn('child-terminal-turn', 'Research durably'),
  );
  await using _worker = await runtime.work();
  await queue.runNext();

  assert.equal(await streamStore.getStreamStatus(childTurn.id), 'completed');
  const completion = await mailboxStore.drain({
    chatId: 'root-chat',
    userId: 'user-1',
  });
  assert.equal(completion.length, 1);
  assert.equal(completion[0]?.type, 'FINAL_ANSWER');
  assert.equal(completion[0]?.content, 'durable result');
});

test('a stale orphan retry cannot clear or supersede a successor turn', async () => {
  const store = new DelayedStaleLatestTurnStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(
    FailTwiceMailboxEnqueueStore.declaration,
  );
  const mailboxStore = new FailTwiceMailboxEnqueueStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const successorStarted: PromiseWithResolvers<void> = Promise.withResolvers();
  const releaseSuccessor: PromiseWithResolvers<void> = Promise.withResolvers();
  let childCalls = 0;
  const researcher = defineAgent({
    name: 'researcher',
    model: new MockLanguageModelV4({
      doStream: async () => {
        childCalls++;
        if (childCalls === 1) return textResult('old result');
        return {
          stream: new ReadableStream({
            async start(controller) {
              successorStarted.resolve();
              await releaseSuccessor.promise;
              controller.enqueue({
                type: 'text-start' as const,
                id: 'successor-text',
              });
              controller.enqueue({
                type: 'text-delta' as const,
                id: 'successor-text',
                delta: 'successor result',
              });
              controller.enqueue({
                type: 'text-end' as const,
                id: 'successor-text',
              });
              controller.enqueue({
                type: 'finish' as const,
                finishReason: { unified: 'stop' as const, raw: '' },
                usage,
              });
              controller.close();
            },
          }),
        };
      },
    }),
    sandbox: buildSandbox(),
    instructions: [],
  });
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: textModel('root reply', []),
      sandbox: buildSandbox(),
      instructions: [],
      subagents: [researcher],
    }),
  );
  const runtimeStack10 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack10);
  await createAgentChats(store, [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'orphan-race-child',
      path: '/root/research',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
  ]);

  const child = { chatId: 'orphan-race-child', userId: 'user-1' };
  await runtime.enqueue(
    child,
    userTurn('stale-orphan-turn', 'Produce the old result'),
  );
  const staleTurn = queue.turns.at(0);
  assert.ok(staleTurn);
  await using _worker = await runtime.work();
  await assert.rejects(
    queue.runNext(),
    /simulated repeated completion mailbox failure/,
  );

  const storedChild = await store.getChat(child.chatId);
  assert.ok(storedChild?.metadata);
  const metadataWithoutLatest = structuredClone(storedChild.metadata);
  const zukhrufWithoutLatest = metadataWithoutLatest.zukhruf;
  assert.ok(isRecord(zukhrufWithoutLatest));
  delete zukhrufWithoutLatest.lastTurnId;
  await store.updateChat(child.chatId, () => ({
    metadata: metadataWithoutLatest,
  }));

  store.arm(staleTurn.streamId);
  const staleRetry = queue.retryOrphan(
    staleTurn,
    'retry the stale orphan callback',
  );
  await store.staleWriteStarted.wait();
  const successorTurn = await runtime.enqueue(
    child,
    userTurn('successor-turn', 'Produce the successor result'),
  );
  const successor = queue.runNext();
  await successorStarted.promise;
  try {
    store.release();
    await staleRetry;
    const staleProjection = await mailboxStore.drain({
      chatId: 'root-chat',
      userId: 'user-1',
    });
    assert.equal(staleProjection.length, 1);
    assert.equal(staleProjection[0]?.content, 'old result');
    await runtime.deliver(
      createInterAgentCommunication({
        author: { chatId: 'root-chat', userId: 'user-1' },
        recipient: child,
        content: 'mail while the successor is active',
      }),
      MessageDeliveryModes.QueueOnly,
    );

    const chat = await store.getChat(child.chatId);
    const metadata = threadMetadataSchema.parse(chat?.metadata);
    assert.deepStrictEqual(
      {
        successorActivityPreserved: queue.turns.some(
          (turn) => turn.kind === 'mailbox' && turn.chatId === child.chatId,
        ),
        latestTurnId: metadata.zukhruf.lastTurnId,
      },
      {
        successorActivityPreserved: true,
        latestTurnId: successorTurn.id,
      },
    );
  } finally {
    releaseSuccessor.resolve();
    await successor;
  }
});

test('terminal child recovery does not duplicate a completion committed before a crash', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(
    CommitThenFailFirstMailboxStore.declaration,
  );
  const mailboxStore = new CommitThenFailFirstMailboxStore(
    mailboxStoreDatabase,
  );
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: textModel('one durable result', []),
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: textModel('root reply', []),
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack11 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack11);

  for (const chat of [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'child-chat',
      path: '/root/research',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
  ]) {
    await store.createChat({
      id: chat.id,
      userId: 'user-1',
      metadata: {
        zukhrufTreeId: 'root-chat',
        zukhruf: {
          path: chat.path,
          parentChatId: chat.parentChatId,
          declarationName: chat.declarationName,
        },
      },
    });
  }

  await runtime.enqueue(
    { chatId: 'child-chat', userId: 'user-1' },
    userTurn('idempotent-child-turn', 'Research once'),
  );
  await using _worker = await runtime.work();
  await queue.runNext();

  const completions = await mailboxStore.drain({
    chatId: 'root-chat',
    userId: 'user-1',
  });
  assert.equal(completions.length, 1);
  assert.equal(completions[0]?.type, 'FINAL_ANSWER');
  assert.equal(completions[0]?.content, 'one durable result');
});

test('a failed child asynchronously notifies its parent with the terminal status', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const sandbox = buildSandbox();
  const failedListPrompts: unknown[] = [];
  const researcher = defineAgent({
    name: 'researcher',
    model: new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.error(new Error('child model exploded'));
          },
        }),
      }),
    }),
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: listAgentsModel(failedListPrompts),
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack12 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack12);

  for (const chat of [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'failed-child-chat',
      path: '/root/research',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
  ]) {
    await store.createChat({
      id: chat.id,
      userId: 'user-1',
      metadata: {
        zukhrufTreeId: 'root-chat',
        zukhruf: {
          path: chat.path,
          parentChatId: chat.parentChatId,
          declarationName: chat.declarationName,
        },
      },
    });
  }

  const failedTurn = await runtime.enqueue(
    { chatId: 'failed-child-chat', userId: 'user-1' },
    userTurn('failed-child-turn', 'Run the risky research'),
  );
  await using _worker = await runtime.work();
  await queue.runNext();

  assert.equal(await streamStore.getStreamStatus(failedTurn.id), 'failed');
  const notifications = await mailboxStore.drain({
    chatId: 'root-chat',
    userId: 'user-1',
  });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.type, 'FINAL_ANSWER');
  assert.equal(notifications[0]?.metadata?.status, 'failed');
  assert.equal(notifications[0]?.content, 'Agent failed: An error occurred.');

  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('list-failed-child', 'Inspect failed agents'),
  );
  await queue.runNext();
  assert.match(
    JSON.stringify(failedListPrompts[0]),
    /"agent_status":\{"errored":"An error occurred\."\}/,
  );
});

test('list_agents reports a child whose turn fails before setup completes', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(
    FailFirstMailboxBeginStore.declaration,
  );
  const mailboxStore = new FailFirstMailboxBeginStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const childCalls: unknown[] = [];
  const listedPrompts: unknown[] = [];
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: textModel('must not run', childCalls),
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: listAgentsModel(listedPrompts),
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack13 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack13);

  for (const chat of [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'setup-failed-child',
      path: '/root/research',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
  ]) {
    await store.createChat({
      id: chat.id,
      userId: 'user-1',
      metadata: {
        zukhrufTreeId: 'root-chat',
        zukhruf: {
          path: chat.path,
          parentChatId: chat.parentChatId,
          declarationName: chat.declarationName,
        },
      },
    });
  }

  const failedTurn = await runtime.enqueue(
    { chatId: 'setup-failed-child', userId: 'user-1' },
    userTurn('setup-failed-turn', 'Start the child'),
  );
  await using _worker = await runtime.work();
  await queue.runNext();

  assert.equal(childCalls.length, 0);
  assert.equal(await streamStore.getStreamStatus(failedTurn.id), 'failed');

  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('list-setup-failed-child', 'Inspect failed agents'),
  );
  await queue.runNext();
  assert.match(
    JSON.stringify(listedPrompts[0]),
    /"agent_status":\{"errored":"simulated mailbox setup failure"\}/,
  );
});

// Codex never notifies a parent of an interrupted child: `is_final` is false
// for `AgentStatus::Interrupted` (core/src/agent/status.rs:26-31), and
// multi_agent_v2_interrupted_turn_does_not_notify_parent pins it
// (core/src/tools/handlers/multi_agents_tests.rs:2118, origin/main 045a11fe2).
test('a child cancelled while running sends its parent no final answer', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const samplingStarted: PromiseWithResolvers<void> = Promise.withResolvers();
  const cancelledListPrompts: unknown[] = [];
  const researcher = defineAgent({
    name: 'researcher',
    model: new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream({
          start() {
            samplingStarted.resolve();
          },
        }),
      }),
    }),
    sandbox: buildSandbox(),
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: listAgentsModel(cancelledListPrompts),
    sandbox: buildSandbox(),
    instructions: [],
    subagents: [researcher],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack14 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack14);

  for (const chat of [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'cancelled-child-chat',
      path: '/root/research',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
  ]) {
    await store.createChat({
      id: chat.id,
      userId: 'user-1',
      metadata: {
        zukhrufTreeId: 'root-chat',
        zukhruf: {
          path: chat.path,
          parentChatId: chat.parentChatId,
          declarationName: chat.declarationName,
        },
      },
    });
  }

  const cancelledTurn = await runtime.enqueue(
    { chatId: 'cancelled-child-chat', userId: 'user-1' },
    userTurn('cancelled-child-turn', 'Start long research'),
  );
  await using _worker = await runtime.work();
  const executing = queue.runNext();
  await samplingStarted.promise;
  await runtime
    .observe({ chatId: 'cancelled-child-chat', userId: 'user-1' })
    .cancel(cancelledTurn.id);
  await executing;

  assert.equal(
    await streamStore.getStreamStatus(cancelledTurn.id),
    'cancelled',
  );
  assert.deepStrictEqual(
    await mailboxStore.drain({ chatId: 'root-chat', userId: 'user-1' }),
    [],
  );

  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('list-cancelled-child', 'Inspect interrupted agents'),
  );
  await queue.runNext();
  assert.match(
    JSON.stringify(cancelledListPrompts[0]),
    /"agent_status":"interrupted"/,
  );
});

// Codex: an interrupted child never notifies its parent (see above).
test('a child cancelled while queued sends its parent no final answer, though a worker that fetched its job before the cancel still delivers it', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const childCalls: unknown[] = [];
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: textModel('must not run', childCalls),
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: textModel('root reply', []),
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack15 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack15);
  for (const chat of [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'queued-child-chat',
      path: '/root/research',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
  ]) {
    await store.createChat({
      id: chat.id,
      userId: 'user-1',
      metadata: {
        zukhrufTreeId: 'root-chat',
        zukhruf: {
          path: chat.path,
          parentChatId: chat.parentChatId,
          declarationName: chat.declarationName,
        },
      },
    });
  }

  const conversation = { chatId: 'queued-child-chat', userId: 'user-1' };
  const turn = userTurn('cancelled-before-start', 'Never start this');
  const cancelledTurn = await runtime.enqueue(conversation, turn);
  // A worker on another host fetched the job before the cancel removed it.
  const fetched = queue.turns.at(0);
  assert.ok(fetched);
  await runtime.observe(conversation).cancel(cancelledTurn.id);
  queue.turns.push(fetched);

  await using _worker = await runtime.work();

  await queue.runNext();

  assert.equal(childCalls.length, 0);
  assert.deepStrictEqual(
    await mailboxStore.drain({ chatId: 'root-chat', userId: 'user-1' }),
    [],
  );
});

test('send_message resolves a canonical sibling path and queues mail without waking it', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  let senderCalls = 0;
  const senderModel = new MockLanguageModelV4({
    doStream: async () => {
      senderCalls++;
      if (senderCalls === 1) {
        return toolCallResult({
          toolCallId: 'send-1',
          toolName: 'send_message',
          input: JSON.stringify({
            target: '/root/reviewer',
            message: 'Check this conclusion',
          }),
        });
      }
      return textResult('message sent');
    },
  });
  const sandbox = buildSandbox();
  const sender = defineAgent({
    name: 'sender',
    model: senderModel,
    sandbox,
    instructions: [],
  });
  const reviewer = defineAgent({
    name: 'reviewer',
    model: textModel('reviewed', []),
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: textModel('root reply', []),
    sandbox,
    instructions: [],
    subagents: [sender, reviewer],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack16 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack16);

  for (const chat of [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'sender-chat',
      path: '/root/sender',
      parentChatId: 'root-chat',
      declarationName: 'sender',
    },
    {
      id: 'reviewer-chat',
      path: '/root/reviewer',
      parentChatId: 'root-chat',
      declarationName: 'reviewer',
    },
  ]) {
    await store.createChat({
      id: chat.id,
      userId: 'user-1',
      metadata: {
        zukhrufTreeId: 'root-chat',
        zukhruf: {
          path: chat.path,
          parentChatId: chat.parentChatId,
          declarationName: chat.declarationName,
        },
      },
    });
  }

  await runtime.enqueue(
    { chatId: 'sender-chat', userId: 'user-1' },
    userTurn('sender-turn', 'Send the review request'),
  );
  await using _worker = await runtime.work();
  await queue.runNext();

  assert.equal(senderCalls, 2);
  assert.equal(queue.turns.length, 0, 'send_message does not wake the target');
  const messages = await mailboxStore.drain({
    chatId: 'reviewer-chat',
    userId: 'user-1',
  });
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.type, 'MESSAGE');
  assert.equal(messages[0]?.author.chatId, 'sender-chat');
  assert.equal(messages[0]?.recipient.chatId, 'reviewer-chat');
  assert.equal(messages[0]?.content, 'Check this conclusion');
  assert.equal(messages[0]?.triggerTurn, false);
  assert.deepEqual(messages[0]?.metadata, {
    authorPath: '/root/sender',
    recipientPath: '/root/reviewer',
  });
});

test('followup_task wakes a non-root target with a new task', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  let rootCalls = 0;
  const rootModel = new MockLanguageModelV4({
    doStream: async () => {
      rootCalls++;
      if (rootCalls === 1) {
        return toolCallResult({
          toolCallId: 'followup-1',
          toolName: 'followup_task',
          input: JSON.stringify({
            target: '/root/researcher',
            message: 'Verify the edge case',
          }),
        });
      }
      return textResult('follow-up assigned');
    },
  });
  const researcherCalls: unknown[] = [];
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: textModel('follow-up complete', researcherCalls),
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: rootModel,
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack17 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack17);

  for (const chat of [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'researcher-chat',
      path: '/root/researcher',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
  ]) {
    await store.createChat({
      id: chat.id,
      userId: 'user-1',
      metadata: {
        zukhrufTreeId: 'root-chat',
        zukhruf: {
          path: chat.path,
          parentChatId: chat.parentChatId,
          declarationName: chat.declarationName,
        },
      },
    });
  }

  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('root-turn', 'Assign follow-up work'),
  );
  await using _worker = await runtime.work();
  await queue.runNext();

  assert.equal(rootCalls, 2);
  assert.equal(researcherCalls.length, 0);
  assert.equal(queue.turns.length, 1);
  assert.equal(queue.turns[0]?.kind, 'mailbox');
  assert.equal(queue.turns[0]?.chatId, 'researcher-chat');

  await queue.runNext();
  assert.equal(researcherCalls.length, 1);
  const prompt = JSON.stringify(researcherCalls[0]);
  assert.match(prompt, /Message Type: NEW_TASK/);
  assert.match(prompt, /Sender: \/root/);
  assert.match(prompt, /Verify the edge case/);
  assert.equal(queue.turns.length, 0);

  const completion = await mailboxStore.drain({
    chatId: 'root-chat',
    userId: 'user-1',
  });
  assert.equal(completion.length, 1);
  assert.equal(completion[0]?.type, 'FINAL_ANSWER');
  assert.equal(completion[0]?.content, 'follow-up complete');
});

// Codex's interrupt_agent reports the prior status and sends the parent
// nothing (core/src/tools/handlers/multi_agents_v2/interrupt_agent.rs).
test('interrupt_agent cancels the oldest queued child turn, reports its prior status and sends no final answer', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  let rootCalls = 0;
  let promptAfterInterrupt: unknown;
  const rootModel = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      rootCalls++;
      if (rootCalls === 1) {
        return toolCallResponse('interrupt_agent', 'interrupt-child', {
          target: '/root/researcher',
        });
      }
      if (rootCalls === 2) {
        return toolCallResponse('list_agents', 'list-interrupted-child', {});
      }
      if (rootCalls === 4) {
        return toolCallResponse('followup_task', 'reuse-child', {
          target: '/root/researcher',
          message: 'Start a fresh task',
        });
      }
      if (rootCalls === 3) promptAfterInterrupt = prompt;
      return textResult('child interrupted');
    },
  });
  const sandbox = buildSandbox();
  const researcherCalls: unknown[] = [];
  const researcher = defineAgent({
    name: 'researcher',
    model: textModel('fresh task complete', researcherCalls),
    sandbox,
    instructions: [],
  });
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: rootModel,
      sandbox,
      instructions: [],
      subagents: [researcher],
    }),
  );
  const runtimeStack18 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack18);
  await createAgentChats(store, [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'researcher-chat',
      path: '/root/researcher',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
  ]);

  const child = await runtime.enqueue(
    { chatId: 'researcher-chat', userId: 'user-1' },
    userTurn('child-turn', 'research this'),
  );
  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('root-turn', 'stop the child'),
  );
  await using _worker = await runtime.work();
  await queue.runNextFor('root-chat');

  const prompt = JSON.stringify(promptAfterInterrupt);
  assert.match(prompt, /"previous_status":"pending_init"/);
  assert.doesNotMatch(prompt, /Message Type: FINAL_ANSWER/);
  assert.match(prompt, /"agent_status":"interrupted"/);
  assert.equal(await streamStore.getStreamStatus(child.id), 'cancelled');
  assert.equal(
    queue.turns.some((turn) => turn.streamId === child.id),
    false,
  );
  assert.equal(
    await mailboxStore.hasPending({ chatId: 'root-chat', userId: 'user-1' }),
    false,
  );
  assert.equal(rootCalls, 3);

  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('reuse-root-turn', 'assign fresh work'),
  );
  await queue.runNextFor('root-chat');
  assert.equal(queue.turns.length, 1);
  assert.equal(queue.turns[0]?.kind, 'mailbox');
  assert.equal(queue.turns[0]?.chatId, 'researcher-chat');
  await queue.runNextFor('researcher-chat');
  assert.equal(
    researcherCalls.length,
    1,
    'the interrupted agent remains reusable',
  );
});

test('interrupt_agent aborts a running child across runtime instances without queue-local access and sends no final answer', async (t) => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queueState = new SharedTurnQueueState();
  const rootQueue = new SharedControlledTurnQueue(queueState);
  const childQueue = new SharedControlledTurnQueue(queueState);
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const childStarted: PromiseWithResolvers<void> = Promise.withResolvers();
  let childCalls = 0;
  const childModel = new MockLanguageModelV4({
    doStream: async () => {
      childCalls++;
      childStarted.resolve();
      return {
        stream: simulateReadableStream({
          initialDelayInMs: 5_000,
          chunks: [
            { type: 'text-start', id: 'child-text' },
            {
              type: 'text-delta',
              id: 'child-text',
              delta: 'must not complete',
            },
            { type: 'text-end', id: 'child-text' },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: '' },
              usage,
            },
          ],
        }),
      };
    },
  });

  let rootCalls = 0;
  let promptAfterInterrupt: unknown;
  const rootModel = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      rootCalls++;
      if (rootCalls === 1) {
        return toolCallResponse('interrupt_agent', 'interrupt-active-child', {
          target: '/root/researcher',
        });
      }
      promptAfterInterrupt = prompt;
      return textResult('active child interrupted');
    },
  });
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: childModel,
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: rootModel,
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  await createAgentChats(store, [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'researcher-chat',
      path: '/root/researcher',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
  ]);
  const rootRuntimeSetup = new AgentRuntime(root);
  const rootRuntimeStack = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue: rootQueue,
    }),
    clock: globalThis,
  }));
  const rootRuntime = await rootRuntimeSetup.initialize(rootRuntimeStack);
  const childRuntimeSetup = new AgentRuntime(root);
  const childRuntimeStack = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue: childQueue,
    }),
    clock: globalThis,
  }));
  const childRuntime = await childRuntimeSetup.initialize(childRuntimeStack);
  await using _rootWorker = await rootRuntime.work();
  await using _childWorker = await childRuntime.work();

  const child = await childRuntime.enqueue(
    { chatId: 'researcher-chat', userId: 'user-1' },
    userTurn('active-child-turn', 'start long research'),
  );
  const activeChild = childQueue.runNextFor('researcher-chat');
  await untilAborted(childStarted.promise, t.signal);
  await rootRuntime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('interrupting-root-turn', 'interrupt the child'),
  );
  await rootQueue.runNextFor('root-chat');
  await untilAborted(activeChild, t.signal);

  const prompt = JSON.stringify(promptAfterInterrupt);
  assert.match(prompt, /"previous_status":"running"/);
  assert.doesNotMatch(prompt, /Message Type: FINAL_ANSWER/);
  assert.equal(childCalls, 1);
  assert.equal(await streamStore.getStreamStatus(child.id), 'cancelled');
  assert.equal(
    await mailboxStore.hasPending({ chatId: 'root-chat', userId: 'user-1' }),
    false,
    "the child's exit sends the root no final answer either",
  );
});

test('interrupt_agent rejects root and self targets', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  let calls = 0;
  let finalPrompt: unknown;
  const caller = defineAgent({
    name: 'caller',
    model: new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        calls++;
        if (calls === 1) {
          return toolCallResponse('interrupt_agent', 'interrupt-root', {
            target: '/root',
          });
        }
        if (calls === 2) {
          return toolCallResponse('interrupt_agent', 'interrupt-self', {
            target: '/root/caller',
          });
        }
        finalPrompt = prompt;
        return textResult('invalid targets rejected');
      },
    }),
    sandbox: buildSandbox(),
    instructions: [],
  });
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'root',
      model: textModel('root', []),
      sandbox: buildSandbox(),
      instructions: [],
      subagents: [caller],
    }),
  );
  const runtimeStack20 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack20);
  await createAgentChats(store, [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'caller-chat',
      path: '/root/caller',
      parentChatId: 'root-chat',
      declarationName: 'caller',
    },
  ]);

  await runtime.enqueue(
    { chatId: 'caller-chat', userId: 'user-1' },
    userTurn('invalid-interrupts', 'try invalid targets'),
  );
  await using _worker = await runtime.work();
  await queue.runNextFor('caller-chat');

  const prompt = JSON.stringify(finalPrompt);
  assert.match(prompt, /"Error: root is not a spawned agent"/);
  assert.match(
    prompt,
    /"Error: an agent cannot interrupt itself; return your result and let the parent interrupt you if needed"/,
  );
});

test('interrupt_agent leaves terminal and approval-paused children unchanged', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const sandbox = buildSandbox();
  const completed = defineAgent({
    name: 'completed',
    model: textModel('completed child', []),
    sandbox,
    instructions: [],
  });
  const paused = defineAgent({
    name: 'paused',
    model: new MockLanguageModelV4({
      doStream: async () =>
        toolCallResponse('publish', 'publish-paused-result', {
          report: 'ready',
        }),
    }),
    sandbox,
    instructions: [],
    toolApproval: { publish: 'user-approval' },
    tools: {
      publish: defineTool({
        description: 'Publish a report',
        inputSchema: z.object({ report: z.string() }),
        execute: async ({ report }) => report,
      }),
    },
  });
  let rootCalls = 0;
  let finalPrompt: unknown;
  const root = defineAgent({
    name: 'root',
    model: new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        rootCalls++;
        if (rootCalls === 1) {
          return toolCallResponse('interrupt_agent', 'interrupt-completed', {
            target: '/root/completed',
          });
        }
        if (rootCalls === 2) {
          return toolCallResponse('interrupt_agent', 'interrupt-paused', {
            target: '/root/paused',
          });
        }
        finalPrompt = prompt;
        return textResult('terminal children unchanged');
      },
    }),
    sandbox,
    instructions: [],
    subagents: [completed, paused],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack21 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack21);
  await createAgentChats(store, [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'completed-chat',
      path: '/root/completed',
      parentChatId: 'root-chat',
      declarationName: 'completed',
    },
    {
      id: 'paused-chat',
      path: '/root/paused',
      parentChatId: 'root-chat',
      declarationName: 'paused',
    },
  ]);

  const completedTurn = await runtime.enqueue(
    { chatId: 'completed-chat', userId: 'user-1' },
    userTurn('completed-turn', 'finish'),
  );
  const pausedTurn = await runtime.enqueue(
    { chatId: 'paused-chat', userId: 'user-1' },
    userTurn('paused-turn', 'prepare publication'),
  );
  await using _worker = await runtime.work();
  await queue.runNextFor('completed-chat');
  await queue.runNextFor('paused-chat');
  await mailboxStore.drain({ chatId: 'root-chat', userId: 'user-1' });

  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('inspect-terminal-interrupts', 'interrupt terminal children'),
  );
  await queue.runNextFor('root-chat');

  const prompt = JSON.stringify(finalPrompt);
  assert.match(prompt, /"previous_status":\{"completed":"completed child"\}/);
  assert.match(prompt, /"previous_status":"running"/);
  assert.equal(
    await streamStore.getStreamStatus(completedTurn.id),
    'completed',
  );
  assert.equal(await streamStore.getStreamStatus(pausedTurn.id), 'completed');
  assert.equal(
    await mailboxStore.hasPending({ chatId: 'root-chat', userId: 'user-1' }),
    false,
    'no new terminal projection is emitted for no-op interruptions',
  );
});

test('wait_agent returns for pending caller mail without consuming it', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const conversation = { chatId: 'root-chat', userId: 'user-1' };
  const prompts: unknown[] = [];
  let calls = 0;
  const model = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      prompts.push(prompt);
      calls++;
      if (calls === 1) {
        await runtime.deliver(
          createInterAgentCommunication({
            author: { chatId: 'child-chat', userId: 'user-1' },
            recipient: conversation,
            content: 'mail delivered before the wait tool executes',
          }),
          MessageDeliveryModes.QueueOnly,
        );
        return toolCallResponse('wait_agent', 'wait-for-caller-mail', {
          timeout_ms: 10_000,
        });
      }
      return textResult('caller observed its pending mail');
    },
  });
  const root = defineAgent({
    name: 'root',
    model,
    sandbox: buildSandbox(),
    instructions: [],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack22 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack22);

  await runtime.enqueue(
    conversation,
    userTurn('wait-for-pending-mail', 'Wait for an agent response'),
  );
  await using _worker = await runtime.work();
  await queue.runNext();

  assert.equal(calls, 2);
  const secondPrompt = JSON.stringify(prompts[1]);
  assert.match(secondPrompt, /"timed_out":false/);
  assert.match(secondPrompt, /mail delivered before the wait tool executes/);
  assert.equal(
    await mailboxStore.hasPending(conversation),
    false,
    'the next model step consumes mail that wait_agent left pending',
  );
});

test('wait_agent is released by cross-runtime mail that reaches the next model step', async (t) => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queueState = new SharedTurnQueueState();
  const callerQueue = new SharedControlledTurnQueue(queueState);
  const deliveryQueue = new SharedControlledTurnQueue(queueState);
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const conversation = { chatId: 'root-chat', userId: 'user-1' };
  const waitRequested: PromiseWithResolvers<void> = Promise.withResolvers();
  const prompts: unknown[] = [];
  let calls = 0;
  const model = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      prompts.push(prompt);
      calls++;
      if (calls === 1) {
        waitRequested.resolve();
        return toolCallResponse('wait_agent', 'wait-for-cross-runtime-mail', {
          timeout_ms: 10_000,
        });
      }
      return textResult('cross-runtime mail observed');
    },
  });
  const root = defineAgent({
    name: 'root',
    model,
    sandbox: buildSandbox(),
    instructions: [],
  });
  const callerRuntimeSetup = new AgentRuntime(root);
  const callerRuntimeStack = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue: callerQueue,
    }),
    clock: globalThis,
  }));
  const callerRuntime = await callerRuntimeSetup.initialize(callerRuntimeStack);
  const deliveryRuntimeSetup = new AgentRuntime(root);
  const deliveryRuntimeStack = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue: deliveryQueue,
    }),
    clock: globalThis,
  }));
  const deliveryRuntime =
    await deliveryRuntimeSetup.initialize(deliveryRuntimeStack);
  await using _callerWorker = await callerRuntime.work();
  await using _deliveryWorker = await deliveryRuntime.work();

  await callerRuntime.enqueue(
    conversation,
    userTurn('cross-runtime-wait', 'Wait for the remote result'),
  );
  const running = callerQueue.runNextFor(conversation.chatId);
  await untilAborted(waitRequested.promise, t.signal);
  await deliveryRuntime.deliver(
    createInterAgentCommunication({
      author: { chatId: 'remote-child', userId: 'user-1' },
      recipient: conversation,
      content: 'mail from another runtime instance',
    }),
    MessageDeliveryModes.QueueOnly,
  );
  await untilAborted(running, t.signal);

  assert.equal(calls, 2);
  const secondPrompt = JSON.stringify(prompts[1]);
  assert.match(secondPrompt, /"timed_out":false/);
  assert.match(secondPrompt, /mail from another runtime instance/);
  assert.equal(await mailboxStore.hasPending(conversation), false);

  await callerQueue.runNextFor(conversation.chatId);
  assert.equal(
    calls,
    2,
    'the serialized fallback is empty after safe-step delivery',
  );
});

test('wait_agent reports a bounded timeout when no mail arrives', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const prompts: unknown[] = [];
  let calls = 0;
  const model = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      prompts.push(prompt);
      calls++;
      if (calls === 1) {
        return toolCallResponse('wait_agent', 'wait-until-timeout', {
          timeout_ms: 10_000,
        });
      }
      return textResult('continued after timeout');
    },
  });
  const root = defineAgent({
    name: 'root',
    model,
    sandbox: buildSandbox(),
    instructions: [],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack23 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack23);

  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('bounded-wait', 'Wait briefly'),
  );
  await using _worker = await runtime.work();
  await queue.runNext();

  assert.equal(calls, 2);
  assert.match(JSON.stringify(prompts[1]), /"timed_out":true/);
});

test('cancelling the caller aborts an active wait_agent call', async (t) => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(WaitObservedMailboxStore.declaration);
  const mailboxStore = new WaitObservedMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  let calls = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      calls++;
      return toolCallResponse('wait_agent', 'cancel-active-wait', {
        timeout_ms: 10_000,
      });
    },
  });
  const root = defineAgent({
    name: 'root',
    model,
    sandbox: buildSandbox(),
    instructions: [],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack24 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack24);
  const conversation = { chatId: 'root-chat', userId: 'user-1' };
  const enqueued = await runtime.enqueue(
    conversation,
    userTurn('cancel-wait', 'Wait until cancelled'),
  );
  await using _worker = await runtime.work();
  const running = queue.runNext();
  await untilAborted(mailboxStore.pendingChecked.wait(), t.signal);

  await runtime.observe(conversation).cancel(enqueued.id);
  await untilAborted(running, t.signal);

  assert.equal(calls, 1);
  assert.equal(await streamStore.getStreamStatus(enqueued.id), 'cancelled');
});

test('send_message crosses runtime instances and reaches an active recipient at its next model step', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queueState = new SharedTurnQueueState();
  const senderQueue = new SharedControlledTurnQueue(queueState);
  const recipientQueue = new SharedControlledTurnQueue(queueState);
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const recipientStarted: PromiseWithResolvers<void> = Promise.withResolvers();
  const releaseRecipient: PromiseWithResolvers<void> = Promise.withResolvers();
  const recipientPrompts: unknown[] = [];
  let recipientCalls = 0;
  const recipientModel = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      recipientPrompts.push(prompt);
      recipientCalls++;
      if (recipientCalls === 1) {
        recipientStarted.resolve();
        await releaseRecipient.promise;
        return toolCallResponse('list_agents', 'recipient-safe-boundary', {});
      }
      return textResult('recipient incorporated the update');
    },
  });

  let senderCalls = 0;
  const senderModel = new MockLanguageModelV4({
    doStream: async () => {
      senderCalls++;
      if (senderCalls === 1) {
        return toolCallResponse('send_message', 'cross-runtime-message', {
          target: '/root/recipient',
          message: 'Evidence from the sender runtime',
        });
      }
      return textResult('message sent');
    },
  });

  const sandbox = buildSandbox();
  const sender = defineAgent({
    name: 'sender',
    model: senderModel,
    sandbox,
    instructions: [],
  });
  const recipient = defineAgent({
    name: 'recipient',
    model: recipientModel,
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: textModel('root reply', []),
    sandbox,
    instructions: [],
    subagents: [sender, recipient],
  });

  await createAgentChats(store, [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'sender-chat',
      path: '/root/sender',
      parentChatId: 'root-chat',
      declarationName: 'sender',
    },
    {
      id: 'recipient-chat',
      path: '/root/recipient',
      parentChatId: 'root-chat',
      declarationName: 'recipient',
    },
  ]);

  const senderRuntimeSetup = new AgentRuntime(root);
  const senderRuntimeStack = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue: senderQueue,
    }),
    clock: globalThis,
  }));
  const senderRuntime = await senderRuntimeSetup.initialize(senderRuntimeStack);
  const recipientRuntimeSetup = new AgentRuntime(root);
  const recipientRuntimeStack = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue: recipientQueue,
    }),
    clock: globalThis,
  }));
  const recipientRuntime = await recipientRuntimeSetup.initialize(
    recipientRuntimeStack,
  );
  await using _senderWorker = await senderRuntime.work();
  await using _recipientWorker = await recipientRuntime.work();

  await recipientRuntime.enqueue(
    { chatId: 'recipient-chat', userId: 'user-1' },
    userTurn('recipient-active-turn', 'Start reviewing'),
  );
  const activeRecipient = recipientQueue.runNextFor('recipient-chat');
  await recipientStarted.promise;

  await senderRuntime.enqueue(
    { chatId: 'sender-chat', userId: 'user-1' },
    userTurn('sender-message-turn', 'Send the new evidence'),
  );
  await senderQueue.runNextFor('sender-chat');

  assert.equal(senderCalls, 2);
  assert.equal(recipientCalls, 1, 'the recipient never runs concurrently');
  assert.equal(queueState.turns.length, 1);
  assert.equal(queueState.turns[0]?.kind, 'mailbox');
  assert.equal(queueState.turns[0]?.chatId, 'recipient-chat');

  releaseRecipient.resolve();
  await activeRecipient;

  assert.equal(recipientCalls, 2);
  const secondPrompt = JSON.stringify(recipientPrompts[1]);
  assert.match(secondPrompt, /Message Type: MESSAGE/);
  assert.match(secondPrompt, /Sender: \/root\/sender/);
  assert.match(secondPrompt, /Evidence from the sender runtime/);

  await recipientQueue.runNextFor('recipient-chat');
  assert.equal(
    recipientCalls,
    2,
    'the serialized fallback is a no-op after safe-step delivery',
  );
  assert.equal(queueState.turns.length, 0);
});

test('followup_task crosses runtime instances and wakes an idle recipient', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queueState = new SharedTurnQueueState();
  const senderQueue = new SharedControlledTurnQueue(queueState);
  const recipientQueue = new SharedControlledTurnQueue(queueState);
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  let senderCalls = 0;
  const senderModel = new MockLanguageModelV4({
    doStream: async () => {
      senderCalls++;
      if (senderCalls === 1) {
        return toolCallResponse('followup_task', 'cross-runtime-followup', {
          target: '/root/recipient',
          message: 'Investigate this from the sender runtime',
        });
      }
      return textResult('follow-up sent');
    },
  });
  const recipientPrompts: unknown[] = [];
  const sandbox = buildSandbox();
  const sender = defineAgent({
    name: 'sender',
    model: senderModel,
    sandbox,
    instructions: [],
  });
  const recipient = defineAgent({
    name: 'recipient',
    model: textModel('follow-up complete', recipientPrompts),
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: textModel('root reply', []),
    sandbox,
    instructions: [],
    subagents: [sender, recipient],
  });

  await createAgentChats(store, [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'sender-chat',
      path: '/root/sender',
      parentChatId: 'root-chat',
      declarationName: 'sender',
    },
    {
      id: 'recipient-chat',
      path: '/root/recipient',
      parentChatId: 'root-chat',
      declarationName: 'recipient',
    },
  ]);

  const senderRuntimeSetup = new AgentRuntime(root);
  const senderRuntimeStack2 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue: senderQueue,
    }),
    clock: globalThis,
  }));
  const senderRuntime =
    await senderRuntimeSetup.initialize(senderRuntimeStack2);
  const recipientRuntimeSetup = new AgentRuntime(root);
  const recipientRuntimeStack2 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue: recipientQueue,
    }),
    clock: globalThis,
  }));
  const recipientRuntime = await recipientRuntimeSetup.initialize(
    recipientRuntimeStack2,
  );
  await using _senderWorker = await senderRuntime.work();
  await using _recipientWorker = await recipientRuntime.work();

  await senderRuntime.enqueue(
    { chatId: 'sender-chat', userId: 'user-1' },
    userTurn('sender-followup-turn', 'Assign the follow-up'),
  );
  await senderQueue.runNextFor('sender-chat');

  assert.equal(senderCalls, 2);
  assert.equal(recipientPrompts.length, 0);
  assert.equal(queueState.turns.length, 1);
  assert.equal(queueState.turns[0]?.kind, 'mailbox');
  assert.equal(queueState.turns[0]?.chatId, 'recipient-chat');

  await recipientQueue.runNextFor('recipient-chat');

  assert.equal(recipientPrompts.length, 1);
  const prompt = JSON.stringify(recipientPrompts[0]);
  assert.match(prompt, /Message Type: NEW_TASK/);
  assert.match(prompt, /Sender: \/root\/sender/);
  assert.match(prompt, /Investigate this from the sender runtime/);
  assert.equal(queueState.turns.length, 0);
});

test('followup_task stays behind an unstarted initial ask as a distinct later turn', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  let rootCalls = 0;
  const rootModel = new MockLanguageModelV4({
    doStream: async () => {
      rootCalls++;
      if (rootCalls === 1) {
        return toolCallResult({
          toolCallId: 'queued-followup',
          toolName: 'followup_task',
          input: JSON.stringify({
            target: '/root/researcher',
            message: 'Verify this after the initial task',
          }),
        });
      }
      return textResult('follow-up assigned');
    },
  });
  const researcherPrompts: unknown[] = [];
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: textModel('research complete', researcherPrompts),
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: rootModel,
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack25 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack25);

  for (const chat of [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'researcher-chat',
      path: '/root/researcher',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
  ]) {
    await store.createChat({
      id: chat.id,
      userId: 'user-1',
      metadata: {
        zukhrufTreeId: 'root-chat',
        zukhruf: {
          path: chat.path,
          parentChatId: chat.parentChatId,
          declarationName: chat.declarationName,
        },
      },
    });
  }

  await runtime.enqueue(
    { chatId: 'researcher-chat', userId: 'user-1' },
    userTurn('researcher-initial', 'Do the initial research'),
  );
  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('root-followup', 'Assign follow-up work'),
  );
  await using _worker = await runtime.work();
  await queue.runNextFor('root-chat');

  assert.equal(
    queue.turns.filter((turn) => turn.chatId === 'researcher-chat').length,
    2,
  );
  await queue.runNextFor('researcher-chat');
  assert.equal(researcherPrompts.length, 1);
  assert.match(JSON.stringify(researcherPrompts[0]), /Do the initial research/);
  assert.doesNotMatch(
    JSON.stringify(researcherPrompts[0]),
    /Verify this after the initial task/,
  );

  await queue.runNextFor('researcher-chat');
  assert.equal(researcherPrompts.length, 2);
  assert.match(
    JSON.stringify(researcherPrompts[1]),
    /Verify this after the initial task/,
  );
});

test('followup_task rejects the root agent without storing mail or scheduling a turn', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  let calls = 0;
  let promptAfterTool: unknown;
  const model = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      calls++;
      if (calls === 1) {
        return toolCallResult({
          toolCallId: 'followup-root',
          toolName: 'followup_task',
          input: JSON.stringify({
            target: '/root',
            message: 'Do another root task',
          }),
        });
      }
      promptAfterTool = prompt;
      return textResult('root continues');
    },
  });
  const root = defineAgent({
    name: 'root',
    model,
    sandbox: buildSandbox(),
    instructions: [],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack26 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack26);

  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('root-turn', 'Try an invalid follow-up'),
  );
  await using _worker = await runtime.work();
  await queue.runNext();

  assert.equal(calls, 2);
  assert.match(
    JSON.stringify(promptAfterTool),
    /"Error: Follow-up tasks can't target the root agent"/,
  );
  assert.equal(queue.turns.length, 0);
  assert.equal(
    await mailboxStore.hasPending({ chatId: 'root-chat', userId: 'user-1' }),
    false,
  );
});

test('list_agents returns exact Codex items with canonical paths and current statuses', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  let calls = 0;
  let promptAfterList: unknown;
  const rootModel = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      calls++;
      if (calls === 1) {
        return toolCallResult({
          toolCallId: 'list-1',
          toolName: 'list_agents',
          input: '{}',
        });
      }
      promptAfterList = prompt;
      return textResult('tree listed');
    },
  });
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: textModel('research complete', []),
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: rootModel,
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack27 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack27);

  await store.createChat({
    id: 'root-chat',
    userId: 'user-1',
    metadata: {
      zukhrufTreeId: 'root-chat',
      zukhruf: {
        path: '/root',
        parentChatId: null,
        declarationName: 'root',
      },
    },
  });
  await store.createChat({
    id: 'researcher-chat',
    userId: 'user-1',
    metadata: {
      zukhrufTreeId: 'root-chat',
      zukhruf: {
        path: '/root/researcher',
        parentChatId: 'root-chat',
        declarationName: 'researcher',
      },
    },
  });
  await runtime.enqueue(
    { chatId: 'researcher-chat', userId: 'user-1' },
    userTurn('queued-researcher-turn', 'Research after the root lists'),
  );
  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('root-turn', 'Show the agent tree'),
  );
  await using _worker = await runtime.work();
  await queue.runNextFor('root-chat');

  assert.equal(calls, 2);
  const prompt = JSON.stringify(promptAfterList);
  assert.match(prompt, /"agent_name":"\/root"/);
  assert.match(prompt, /"agent_status":"running"/);
  assert.match(prompt, /"agent_name":"\/root\/researcher"/);
  assert.match(prompt, /"agent_status":"pending_init"/);
  assert.doesNotMatch(prompt, /"last_task_message"/);
});

test('list_agents resolves a relative path prefix and returns only that subtree', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  let calls = 0;
  let promptAfterList: unknown;
  const rootModel = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      calls++;
      if (calls === 1) {
        return toolCallResult({
          toolCallId: 'list-subtree',
          toolName: 'list_agents',
          input: JSON.stringify({ path_prefix: 'planner' }),
        });
      }
      promptAfterList = prompt;
      return textResult('subtree listed');
    },
  });
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: textModel('research complete', []),
    sandbox,
    instructions: [],
  });
  const planner = defineAgent({
    name: 'planner',
    model: textModel('planning complete', []),
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  const reviewer = defineAgent({
    name: 'reviewer',
    model: textModel('review complete', []),
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: rootModel,
    sandbox,
    instructions: [],
    subagents: [planner, reviewer],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack28 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack28);

  for (const chat of [
    {
      id: 'planner-chat',
      path: '/root/planner',
      parentChatId: 'root-chat',
      declarationName: 'planner',
    },
    {
      id: 'researcher-chat',
      path: '/root/planner/researcher',
      parentChatId: 'planner-chat',
      declarationName: 'researcher',
    },
    {
      id: 'reviewer-chat',
      path: '/root/reviewer',
      parentChatId: 'root-chat',
      declarationName: 'reviewer',
    },
  ]) {
    await store.createChat({
      id: chat.id,
      userId: 'user-1',
      metadata: {
        zukhrufTreeId: 'root-chat',
        zukhruf: {
          path: chat.path,
          parentChatId: chat.parentChatId,
          declarationName: chat.declarationName,
        },
      },
    });
  }
  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('root-turn', 'Show the planner subtree'),
  );
  await using _worker = await runtime.work();
  await queue.runNext();

  const prompt = JSON.stringify(promptAfterList);
  assert.match(prompt, /"agent_name":"\/root\/planner"/);
  assert.match(prompt, /"agent_name":"\/root\/planner\/researcher"/);
  assert.doesNotMatch(prompt, /"agent_name":"\/root","/);
  assert.doesNotMatch(prompt, /\/root\/reviewer/);
});

test('list_agents reports a completed child with its result', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  let rootCalls = 0;
  let promptAfterList: unknown;
  const rootModel = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      rootCalls++;
      if (rootCalls === 1) {
        return toolCallResult({
          toolCallId: 'list-completed',
          toolName: 'list_agents',
          input: '{}',
        });
      }
      promptAfterList = prompt;
      return textResult('completion listed');
    },
  });
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: textModel('verified result', []),
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: rootModel,
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack29 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack29);

  for (const chat of [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'researcher-chat',
      path: '/root/researcher',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
  ]) {
    await store.createChat({
      id: chat.id,
      userId: 'user-1',
      metadata: {
        zukhrufTreeId: 'root-chat',
        zukhruf: {
          path: chat.path,
          parentChatId: chat.parentChatId,
          declarationName: chat.declarationName,
        },
      },
    });
  }
  await runtime.enqueue(
    { chatId: 'researcher-chat', userId: 'user-1' },
    userTurn('researcher-turn', 'Verify the storage claim'),
  );
  await using _worker = await runtime.work();
  await queue.runNext();
  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('root-turn', 'Show completed work'),
  );
  await queue.runNext();

  const prompt = JSON.stringify(promptAfterList);
  assert.match(prompt, /"agent_name":"\/root\/researcher"/);
  assert.match(prompt, /"agent_status":\{"completed":"verified result"\}/);
});

test('list_agents reports a completed child with a queued follow-up as running', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  let rootCalls = 0;
  let promptAfterList: unknown;
  const rootModel = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      rootCalls++;
      if (rootCalls === 1) {
        return toolCallResult({
          toolCallId: 'list-scheduled-followup',
          toolName: 'list_agents',
          input: '{}',
        });
      }
      promptAfterList = prompt;
      return textResult('scheduled work listed');
    },
  });
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: textModel('initial result', []),
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: rootModel,
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack30 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack30);

  for (const chat of [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'researcher-chat',
      path: '/root/researcher',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
  ]) {
    await store.createChat({
      id: chat.id,
      userId: 'user-1',
      metadata: {
        zukhrufTreeId: 'root-chat',
        zukhruf: {
          path: chat.path,
          parentChatId: chat.parentChatId,
          declarationName: chat.declarationName,
        },
      },
    });
  }

  await runtime.enqueue(
    { chatId: 'researcher-chat', userId: 'user-1' },
    userTurn('researcher-initial', 'Do the initial research'),
  );
  await using _worker = await runtime.work();
  await queue.runNextFor('researcher-chat');
  await runtime.deliver(
    createInterAgentCommunication({
      author: { chatId: 'root-chat', userId: 'user-1' },
      recipient: { chatId: 'researcher-chat', userId: 'user-1' },
      content: 'Check the new edge case',
    }),
    MessageDeliveryModes.TriggerTurn,
  );
  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('root-list-scheduled', 'Show current work'),
  );
  await queue.runNextFor('root-chat');

  const prompt = JSON.stringify(promptAfterList);
  assert.match(prompt, /"agent_name":"\/root\/researcher"/);
  assert.match(prompt, /"agent_status":"running"/);
  assert.doesNotMatch(prompt, /"completed":"initial result"/);
});

test('nested agents run independently, consume sibling mail, and remain visible from the root', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  let rootCalls = 0;
  let rootPromptAfterList: unknown;
  const rootModel = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      rootCalls++;
      switch (rootCalls) {
        case 1:
          return toolCallResponse('spawn_agent', 'spawn-planner', {
            agent_type: 'planner',
            task_name: 'planner',
            message: 'Plan the investigation',
            fork_turns: 'all',
          });
        case 2:
          return toolCallResponse('spawn_agent', 'spawn-reviewer', {
            agent_type: 'reviewer',
            task_name: 'reviewer',
            message: 'Review the evidence',
            fork_turns: 'all',
          });
        case 3:
          return textResult('root delegated');
        case 4:
          return toolCallResponse('list_agents', 'list-nested-tree', {});
        default:
          rootPromptAfterList = prompt;
          return textResult('root inspected the tree');
      }
    },
  });

  let plannerCalls = 0;
  const plannerModel = new MockLanguageModelV4({
    doStream: async () => {
      plannerCalls++;
      switch (plannerCalls) {
        case 1:
          return toolCallResponse('spawn_agent', 'spawn-researcher', {
            agent_type: 'researcher',
            task_name: 'researcher',
            message: 'Research the edge case',
            fork_turns: 'all',
          });
        case 2:
          return toolCallResponse('send_message', 'message-reviewer', {
            target: '/root/reviewer',
            message: 'Planner evidence for sibling review',
          });
        default:
          return textResult('planner complete');
      }
    },
  });
  const reviewerPrompts: unknown[] = [];
  const researcherPrompts: unknown[] = [];
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: textModel('researcher complete', researcherPrompts),
    sandbox,
    instructions: [],
  });
  const planner = defineAgent({
    name: 'planner',
    model: plannerModel,
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  const reviewer = defineAgent({
    name: 'reviewer',
    model: textModel('reviewer complete', reviewerPrompts),
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: rootModel,
    sandbox,
    instructions: [],
    subagents: [planner, reviewer],
  });
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack31 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack31);

  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('root-delegate', 'Delegate the investigation'),
  );
  await using _worker = await runtime.work();
  await queue.runNext();

  assert.equal(rootCalls, 3);
  assert.equal(queue.turns.length, 2);
  assert.deepEqual(
    queue.turns.map((turn) =>
      turn.kind === 'message'
        ? turn.message.parts.find((part) => part.type === 'text')?.text
        : turn.kind,
    ),
    ['Plan the investigation', 'Review the evidence'],
  );

  await queue.runNext();
  assert.equal(plannerCalls, 3);
  assert.equal(queue.turns.length, 2);

  await queue.runNext();
  assert.equal(reviewerPrompts.length, 1);
  const reviewerPrompt = JSON.stringify(reviewerPrompts[0]);
  assert.match(reviewerPrompt, /Review the evidence/);
  assert.match(reviewerPrompt, /Message Type: MESSAGE/);
  assert.match(reviewerPrompt, /Planner evidence for sibling review/);

  await queue.runNext();
  assert.equal(researcherPrompts.length, 1);
  assert.match(JSON.stringify(researcherPrompts[0]), /Research the edge case/);
  assert.equal(queue.turns.length, 0);

  const chats = await store.listChats({ userId: 'user-1' });
  const chatAtPath = (path: string) =>
    chats.find(
      (chat) =>
        threadMetadataSchema.safeParse(chat.metadata).data?.zukhruf.path ===
        path,
    );
  const reviewerChat = chatAtPath('/root/reviewer');
  assert.ok(reviewerChat);
  const reviewerHistory = await runtime
    .observe({ chatId: reviewerChat.id, userId: reviewerChat.userId })
    .engine.getMessages();
  assert.deepEqual(
    reviewerHistory.flatMap((message) => {
      const communication = communicationMessageMetadataSchema.safeParse(
        message.metadata,
      ).data?.interAgentCommunication;
      return communication?.content !== undefined &&
        communication.content !== ''
        ? [communication.content]
        : [];
    }),
    ['Planner evidence for sibling review'],
  );

  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('root-inspect-tree', 'Inspect all completed agents'),
  );
  await queue.runNext();

  const listed = JSON.stringify(rootPromptAfterList);
  assert.deepEqual(
    ['/root/planner', '/root/planner/researcher', '/root/reviewer'].filter(
      (path) => !listed.includes(`"agent_name":"${path}"`),
    ),
    [],
    'every agent of the tree is listed',
  );
  assert.match(listed, /"completed":"planner complete"/);
  assert.match(listed, /"completed":"researcher complete"/);
  assert.match(listed, /"completed":"reviewer complete"/);
});

test('spawn_agent is rejected with the Codex limit error while the tree has no free execution slot', async (t) => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queueState = new SharedTurnQueueState();
  const rootQueue = new SharedControlledTurnQueue(queueState);
  const childQueue = new SharedControlledTurnQueue(queueState);
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const childStarted: PromiseWithResolvers<void> = Promise.withResolvers();
  const childModel = new MockLanguageModelV4({
    doStream: async () => {
      childStarted.resolve();
      return {
        stream: simulateReadableStream({
          initialDelayInMs: 5_000,
          chunks: [
            { type: 'text-start', id: 'child-text' },
            { type: 'text-delta', id: 'child-text', delta: 'still working' },
            { type: 'text-end', id: 'child-text' },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: '' },
              usage,
            },
          ],
        }),
      };
    },
  });
  let rootCalls = 0;
  let promptAfterSpawn: unknown;
  const rootModel = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      rootCalls++;
      if (rootCalls === 1) {
        return toolCallResponse('spawn_agent', 'spawn-second', {
          agent_type: 'researcher',
          task_name: 'second',
          message: 'Research something else',
          fork_turns: 'none',
        });
      }
      promptAfterSpawn = prompt;
      return textResult('root noted the limit');
    },
  });
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: childModel,
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: rootModel,
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  await createAgentChats(store, [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'researcher-chat',
      path: '/root/researcher',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
  ]);
  const parts = { store, streams: streamsFor(streamStore), mailboxStore };
  const multiAgent = Team.codex({ maxConcurrentThreads: 2 });
  const rootRuntimeSetup = new AgentRuntime(root);
  const rootRuntimeStack2 = defineStack(async () => ({
    storage: new ControlledAgentStorage({ ...parts, queue: rootQueue }),
    clock: globalThis,
    multiAgent,
  }));
  const rootRuntime = await rootRuntimeSetup.initialize(rootRuntimeStack2);
  const childRuntimeSetup = new AgentRuntime(root);
  const childRuntimeStack2 = defineStack(async () => ({
    storage: new ControlledAgentStorage({ ...parts, queue: childQueue }),
    clock: globalThis,
    multiAgent,
  }));
  const childRuntime = await childRuntimeSetup.initialize(childRuntimeStack2);
  await using _rootWorker = await rootRuntime.work();
  await using _childWorker = await childRuntime.work();

  const child = await childRuntime.enqueue(
    { chatId: 'researcher-chat', userId: 'user-1' },
    userTurn('occupying-child-turn', 'start long research'),
  );
  const activeChild = childQueue.runNextFor('researcher-chat');
  await untilAborted(childStarted.promise, t.signal);
  await rootRuntime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('spawn-over-limit', 'spawn another researcher'),
  );
  await rootQueue.runNextFor('root-chat');
  try {
    const prompt = JSON.stringify(promptAfterSpawn);
    assert.equal(rootCalls, 2);
    assert.match(prompt, /collab spawn failed: agent thread limit reached/);
    assert.doesNotMatch(prompt, /\/root\/second/);
    assert.deepStrictEqual(
      (await store.listChats({ userId: 'user-1' }))
        .map((chat) => chat.id)
        .toSorted(),
      ['researcher-chat', 'root-chat'],
      'no child chat is created when the limit is reached',
    );
    assert.deepStrictEqual(
      queueState.turns.map((turn) => turn.chatId),
      [],
      'no child turn is queued when the limit is reached',
    );
  } finally {
    await childRuntime
      .observe({ chatId: 'researcher-chat', userId: 'user-1' })
      .cancel(child.id);
    await untilAborted(activeChild, t.signal);
  }
});

test('followup_task is rejected with the Codex limit error while send_message still queues mail', async (t) => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queueState = new SharedTurnQueueState();
  const rootQueue = new SharedControlledTurnQueue(queueState);
  const childQueue = new SharedControlledTurnQueue(queueState);
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const childStarted: PromiseWithResolvers<void> = Promise.withResolvers();
  const childModel = new MockLanguageModelV4({
    doStream: async () => {
      childStarted.resolve();
      return {
        stream: simulateReadableStream({
          initialDelayInMs: 5_000,
          chunks: [
            { type: 'text-start', id: 'child-text' },
            { type: 'text-delta', id: 'child-text', delta: 'still working' },
            { type: 'text-end', id: 'child-text' },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: '' },
              usage,
            },
          ],
        }),
      };
    },
  });
  let rootCalls = 0;
  let finalPrompt: unknown;
  const rootModel = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      rootCalls++;
      if (rootCalls === 1) {
        return toolCallResponse('followup_task', 'followup-idle', {
          target: '/root/idle',
          message: 'Take another look',
        });
      }
      if (rootCalls === 2) {
        return toolCallResponse('send_message', 'message-idle', {
          target: '/root/idle',
          message: 'For your records',
        });
      }
      finalPrompt = prompt;
      return textResult('root noted the limit');
    },
  });
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: childModel,
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: rootModel,
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  await createAgentChats(store, [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'researcher-chat',
      path: '/root/researcher',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
    {
      id: 'idle-chat',
      path: '/root/idle',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
  ]);
  const parts = { store, streams: streamsFor(streamStore), mailboxStore };
  const multiAgent = Team.codex({ maxConcurrentThreads: 2 });
  const rootRuntimeSetup = new AgentRuntime(root);
  const rootRuntimeStack3 = defineStack(async () => ({
    storage: new ControlledAgentStorage({ ...parts, queue: rootQueue }),
    clock: globalThis,
    multiAgent,
  }));
  const rootRuntime = await rootRuntimeSetup.initialize(rootRuntimeStack3);
  const childRuntimeSetup = new AgentRuntime(root);
  const childRuntimeStack3 = defineStack(async () => ({
    storage: new ControlledAgentStorage({ ...parts, queue: childQueue }),
    clock: globalThis,
    multiAgent,
  }));
  const childRuntime = await childRuntimeSetup.initialize(childRuntimeStack3);
  await using _rootWorker = await rootRuntime.work();
  await using _childWorker = await childRuntime.work();

  const child = await childRuntime.enqueue(
    { chatId: 'researcher-chat', userId: 'user-1' },
    userTurn('occupying-child-turn', 'start long research'),
  );
  const activeChild = childQueue.runNextFor('researcher-chat');
  await untilAborted(childStarted.promise, t.signal);
  await rootRuntime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('followup-over-limit', 'nudge the idle agent'),
  );
  await rootQueue.runNextFor('root-chat');
  try {
    const prompt = JSON.stringify(finalPrompt);
    assert.equal(rootCalls, 3);
    assert.match(prompt, /collab tool failed: agent thread limit reached/);
    assert.deepStrictEqual(
      queueState.turns.map((turn) => turn.chatId),
      [],
      'a rejected follow-up schedules no wake',
    );
    const mail = await mailboxStore.drain({
      chatId: 'idle-chat',
      userId: 'user-1',
    });
    assert.deepStrictEqual(
      mail.map(({ type, content }) => ({ type, content })),
      [{ type: 'MESSAGE', content: 'For your records' }],
      'send_message is never subject to the execution limit',
    );
  } finally {
    await childRuntime
      .observe({ chatId: 'researcher-chat', userId: 'user-1' })
      .cancel(child.id);
    await untilAborted(activeChild, t.signal);
  }
});

test('a settled child frees its execution slot for the next spawn', async () => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queue = new OrphaningTurnQueue();
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  let rootCalls = 0;
  let promptAfterSpawn: unknown;
  const rootModel = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      rootCalls++;
      if (rootCalls === 1) {
        return toolCallResponse('spawn_agent', 'spawn-after-release', {
          agent_type: 'researcher',
          task_name: 'second',
          message: 'Research something else',
          fork_turns: 'none',
        });
      }
      promptAfterSpawn = prompt;
      return textResult('root delegated again');
    },
  });
  const childCalls: unknown[] = [];
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: textModel('research complete', childCalls),
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: rootModel,
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  await createAgentChats(store, [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'researcher-chat',
      path: '/root/researcher',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
  ]);
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack32 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue,
    }),
    clock: globalThis,
    multiAgent: Team.codex({ maxConcurrentThreads: 2 }),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack32);
  await using _worker = await runtime.work();

  await runtime.enqueue(
    { chatId: 'researcher-chat', userId: 'user-1' },
    userTurn('first-child-turn', 'research this'),
  );
  await queue.runNextFor('researcher-chat');
  assert.equal(childCalls.length, 1, 'the first child ran to completion');

  await runtime.enqueue(
    { chatId: 'root-chat', userId: 'user-1' },
    userTurn('spawn-after-release', 'spawn another researcher'),
  );
  await queue.runNextFor('root-chat');

  assert.equal(rootCalls, 2);
  assert.match(JSON.stringify(promptAfterSpawn), /\/root\/second/);
  assert.deepStrictEqual(
    queue.turns.map((turn) => turn.kind),
    ['message'],
    'the second child turn is queued once the first child settled',
  );
});

test('a host cannot start a sub-agent turn while the tree has no free execution slot', async (t) => {
  const store = new InMemoryContextStore();
  const streamStoreDatabase = installed(SqliteStreamStore.declaration);
  const streamStore = new SqliteStreamStore(streamStoreDatabase);
  const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
  const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
  const queueState = new SharedTurnQueueState();
  const childQueue = new SharedControlledTurnQueue(queueState);
  using stores = new DisposableStack();
  stores.defer(() => {
    streamStoreDatabase.close();
    mailboxStoreDatabase.close();
  });

  const childStarted: PromiseWithResolvers<void> = Promise.withResolvers();
  const childModel = new MockLanguageModelV4({
    doStream: async () => {
      childStarted.resolve();
      return {
        stream: simulateReadableStream({
          initialDelayInMs: 5_000,
          chunks: [
            { type: 'text-start', id: 'child-text' },
            { type: 'text-delta', id: 'child-text', delta: 'still working' },
            { type: 'text-end', id: 'child-text' },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: '' },
              usage,
            },
          ],
        }),
      };
    },
  });
  const sandbox = buildSandbox();
  const researcher = defineAgent({
    name: 'researcher',
    model: childModel,
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model: textModel('unused', []),
    sandbox,
    instructions: [],
    subagents: [researcher],
  });
  await createAgentChats(store, [
    {
      id: 'root-chat',
      path: '/root',
      parentChatId: null,
      declarationName: 'root',
    },
    {
      id: 'researcher-chat',
      path: '/root/researcher',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
    {
      id: 'idle-chat',
      path: '/root/idle',
      parentChatId: 'root-chat',
      declarationName: 'researcher',
    },
  ]);
  const runtimeSetup = new AgentRuntime(root);
  const runtimeStack33 = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams: streamsFor(streamStore),
      mailboxStore,
      queue: childQueue,
    }),
    clock: globalThis,
    multiAgent: Team.codex({ maxConcurrentThreads: 2 }),
  }));
  const runtime = await runtimeSetup.initialize(runtimeStack33);
  await using _worker = await runtime.work();

  const child = await runtime.enqueue(
    { chatId: 'researcher-chat', userId: 'user-1' },
    userTurn('occupying-child-turn', 'start long research'),
  );
  const activeChild = childQueue.runNextFor('researcher-chat');
  await untilAborted(childStarted.promise, t.signal);
  try {
    await assert.rejects(
      runtime.enqueue(
        { chatId: 'idle-chat', userId: 'user-1' },
        userTurn('idle-turn-over-limit', 'start while full'),
      ),
      { message: 'agent thread limit reached' },
    );
    assert.deepStrictEqual(
      queueState.turns.map((turn) => turn.chatId),
      [],
      'a rejected sub-agent turn is not queued',
    );
    await runtime.enqueue(
      { chatId: 'root-chat', userId: 'user-1' },
      userTurn('root-turn-while-full', 'the root is never limited'),
    );
    assert.deepStrictEqual(
      queueState.turns.map((turn) => turn.chatId),
      ['root-chat'],
    );
  } finally {
    await runtime
      .observe({ chatId: 'researcher-chat', userId: 'user-1' })
      .cancel(child.id);
    await untilAborted(activeChild, t.signal);
  }
});
