import type {
  JSONSchema7,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import { PGlite } from '@electric-sql/pglite';
import { untilAborted } from '@zukhruf/async';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { TemporaryFiles } from '@zukhruf/fs';
import { describe, it } from '@zukhruf/parameterized-test';
import type { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import {
  type ToolSet,
  type UIMessage,
  type UIMessageChunk,
  isTextUIPart,
  isToolUIPart,
  readUIMessageStream,
  simulateReadableStream,
} from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { Hono } from 'hono';
import assert from 'node:assert/strict';
import { EventEmitter, once as nextEvent } from 'node:events';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getTestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { PgBoss, fromPglite } from 'pg-boss';
import { z } from 'zod';

import {
  type AgentDeclaration,
  type AgentHost,
  type AgentPluginBinding,
  type AgentPluginDefinition,
  type AgentPluginHost,
  AgentRuntime,
  type AgentStack,
  type ClientToolSet,
  PgBossConversationStatusChangeSource,
  PgBossTurnQueue,
  TurnQueue,
  type TurnRef,
  defineAgent,
  defineSandbox,
  defineStack,
  defineTool,
} from '@deepagents/agent';
import { type HttpEnv, http } from '@deepagents/agent/http';
import {
  type ScheduledTaskTransaction,
  ScheduledTasks,
  scheduleFiles,
  schedules,
  schedulesCapabilities,
} from '@deepagents/agent/schedules';
import {
  InMemoryContextStore,
  StreamStore,
  fragment,
  once,
  reminder,
} from '@deepagents/context';
import {
  type ChatSandbox,
  type SandboxContext,
  createBashTool,
} from '@deepagents/sandbox';
import { VirtualSandboxEnvironment } from '@deepagents/sandbox/virtual';
import {
  AgentThread,
  type ConversationActiveFlag,
  type ConversationStatus,
} from '@deepagents/sessions';
import {
  MessageDeliveryModes,
  SqliteMailboxStore,
  createInterAgentCommunication,
} from '@deepagents/team';

import { buildSandbox } from '../testing/build-sandbox.fixture.ts';
import { ControlledAgentStorage } from '../testing/controlled-agent-storage.fixture.ts';
import { deliveredLater } from '../testing/delivered-later.fixture.ts';
import { toolCallResult } from '../testing/stream-results.fixture.ts';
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

const turn = (text: string) => userTurn(`message:${crypto.randomUUID()}`, text);

const LOST_TURN_ERROR = 'turn lost: its queue job was deleted before it ran';

interface ModelTrack {
  active: number;
  maxActive: number;
  calls: string[];
}

function lastUserText(prompt: LanguageModelV4Prompt): string {
  const lastUser = prompt
    .flatMap((message) => (message.role === 'user' ? [message] : []))
    .at(-1);
  return (
    lastUser?.content
      .flatMap((part) => (part.type === 'text' ? [part.text] : []))
      .join('') ?? ''
  );
}

/** The addressing every queued `TurnRef` payload carries. */
const queuedTurnSchema = z.looseObject({
  streamId: z.string(),
  chatId: z.string(),
  userId: z.string(),
  kind: z.enum(['message', 'recovery', 'mailbox']),
});

/** The element catalog snapshot the runtime keeps in `metadata.zukhruf`. */
const elementsMetadataSchema = z.looseObject({
  zukhruf: z.looseObject({ elements: z.unknown() }),
});

/**
 * Replies `reply:<user text>`; throws when the user text contains "boom".
 * Keyed on prompt content (not call index) so AI SDK retries can't skew it.
 * `gate` couples two calls: a "gate-wait" turn holds its stream open until a
 * "gate-open" turn starts (or a 5s fallback), proving cross-chat overlap.
 */
function scriptedModel(
  track: ModelTrack,
  options?: { gate?: PromiseWithResolvers<void> },
) {
  return new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      const text = lastUserText(prompt);
      track.calls.push(text);
      if (text.includes('boom')) throw new Error('model crashed');
      track.active++;
      track.maxActive = Math.max(track.maxActive, track.active);
      if (text.includes('gate-open')) options?.gate?.resolve();

      const deltas = text.includes('gate-wait')
        ? [awaitGate(options?.gate), `reply:${text}`]
        : [`reply:${text}`];

      return {
        stream: buildStream(deltas).pipeThrough(
          new TransformStream({
            flush: () => {
              track.active--;
            },
          }),
        ),
      };
    },
  });
}

function awaitGate(gate?: PromiseWithResolvers<void>): Promise<string> {
  // A gate that never opens fails the test at its own limit.
  return gate?.promise.then(() => 'opened ') ?? Promise.resolve('');
}

function buildStream(deltas: Array<string | Promise<string>>) {
  return new ReadableStream({
    async start(controller) {
      controller.enqueue({ type: 'text-start', id: 't1' });
      for (const delta of deltas) {
        controller.enqueue({
          type: 'text-delta',
          id: 't1',
          delta: await delta,
        });
      }
      controller.enqueue({ type: 'text-end', id: 't1' });
      controller.enqueue({
        type: 'finish',
        finishReason: { unified: 'stop', raw: '' },
        usage,
      });
      controller.close();
    },
  });
}

function slowModel(track: ModelTrack) {
  return new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      track.calls.push(lastUserText(prompt));
      return {
        stream: simulateReadableStream({
          initialDelayInMs: 20,
          chunkDelayInMs: 40,
          chunks: [
            { type: 'text-start', id: 't1' },
            ...Array.from({ length: 40 }, (_, i) => ({
              type: 'text-delta' as const,
              id: 't1',
              delta: `n${i} `,
            })),
            { type: 'text-end', id: 't1' },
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
}

interface ApprovalTrack extends ModelTrack {
  toolRuns: number;
}

function approvalSetup() {
  const track: ApprovalTrack = {
    active: 0,
    maxActive: 0,
    calls: [],
    toolRuns: 0,
  };
  const tools: ToolSet = {
    sendEmail: defineTool({
      description: 'Send an email',
      inputSchema: z.object({ to: z.string() }),
      execute: async ({ to }) => {
        track.toolRuns++;
        return `sent:${to}`;
      },
    }),
  };
  /**
   * Asks containing "send" emit an approval-requiring tool call on their
   * FIRST model call; the continuation (second call for the same ask) replies
   * based on whether the tool result is visible (approved) or not (denied).
   * Other asks reply plainly. Keyed on prompt content, retry-proof.
   */
  const model = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      const text = lastUserText(prompt);
      track.calls.push(text);
      const raw = JSON.stringify(prompt);
      const priorCallsForAsk = track.calls.filter((c) => c === text).length;

      let chunks: LanguageModelV4StreamPart[];
      if (!text.includes('send') || priorCallsForAsk === 1) {
        chunks = text.includes('send')
          ? [
              { type: 'text-start', id: 't1' },
              { type: 'text-delta', id: 't1', delta: 'working ' },
              { type: 'text-end', id: 't1' },
              {
                type: 'tool-call',
                toolCallId: `tc-${text.replaceAll(' ', '_')}`,
                toolName: 'sendEmail',
                input: JSON.stringify({ to: 'a@b.c' }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: '' },
                usage,
              },
            ]
          : [
              { type: 'text-start', id: 't1' },
              { type: 'text-delta', id: 't1', delta: `reply:${text}` },
              { type: 'text-end', id: 't1' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: '' },
                usage,
              },
            ];
      } else {
        const outcome = raw.includes('sent:')
          ? `done:${text}`
          : `denied:${text}`;
        chunks = [
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: outcome },
          { type: 'text-end', id: 't1' },
          { type: 'finish', finishReason: { unified: 'stop', raw: '' }, usage },
        ];
      }
      return {
        stream: simulateReadableStream({ chunks }),
      };
    },
  });
  const agent: AgentDeclaration = {
    ...declaration(model, tools),
    toolApproval: { sendEmail: 'user-approval' },
  };
  return { track, agent, model };
}

function siblingApprovalSetup() {
  const track: ApprovalTrack = {
    active: 0,
    maxActive: 0,
    calls: [],
    toolRuns: 0,
  };
  const tools: ToolSet = {
    sendEmail: defineTool({
      description: 'Send an email',
      inputSchema: z.object({ to: z.string() }),
      execute: async ({ to }) => {
        track.toolRuns++;
        return `sent:${to}`;
      },
    }),
  };
  const model = new MockLanguageModelV4({
    doStream: async () => {
      track.calls.push('request');
      const chunks: LanguageModelV4StreamPart[] =
        track.calls.length === 1
          ? [
              {
                type: 'tool-call',
                toolCallId: 'first-email',
                toolName: 'sendEmail',
                input: JSON.stringify({ to: 'first@example.com' }),
              },
              {
                type: 'tool-call',
                toolCallId: 'second-email',
                toolName: 'sendEmail',
                input: JSON.stringify({ to: 'second@example.com' }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: '' },
                usage,
              },
            ]
          : [
              { type: 'text-start', id: 't1' },
              { type: 'text-delta', id: 't1', delta: 'both approved' },
              { type: 'text-end', id: 't1' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: '' },
                usage,
              },
            ];
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
  const agent: AgentDeclaration = {
    ...declaration(model, tools),
    toolApproval: { sendEmail: 'user-approval' },
  };
  return { track, agent, model };
}

async function pausedToolCall(
  runtime: {
    observe: (c: { chatId: string; userId: string }) => {
      engine: { getMessages(): Promise<UIMessage[]> };
    };
  },
  conversation: { chatId: string; userId: string },
) {
  const head = (await runtime.observe(conversation).engine.getMessages()).at(
    -1,
  );
  assert.ok(head, 'chain has a head message');
  const part = head.parts.find(isToolUIPart);
  assert.ok(part, 'head has a tool part');
  return { head, part };
}

type ApprovalResponse =
  | { toolCallId: string; approved: true }
  | { toolCallId: string; approved: false; reason?: string };

/**
 * A client tool the runtime cannot execute: the first model call asks the
 * user a question; the continuation answers from the client-supplied output.
 */
function clientToolSetup() {
  const inputSchema: JSONSchema7 = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        items: {
          type: 'object',
          properties: { question: { type: 'string' } },
          required: ['question'],
        },
      },
    },
    required: ['questions'],
  };
  const clientTools = {
    ask_user_question: {
      description: 'Ask the user a question',
      inputSchema,
    },
  } satisfies ClientToolSet;
  const track = { calls: 0 };
  const model = new MockLanguageModelV4({
    doStream: async ({ prompt, tools }) => {
      track.calls++;
      const clientTool = tools?.find(
        (candidate) =>
          candidate.type === 'function' &&
          candidate.name === 'ask_user_question',
      );
      assert.ok(clientTool, 'client tool is exposed to every model call');
      assert.ok('description' in clientTool, 'client tool has its description');
      assert.ok(
        'inputSchema' in clientTool,
        'client tool has its input schema',
      );
      assert.equal(clientTool.description, 'Ask the user a question');
      assert.deepStrictEqual(clientTool.inputSchema, inputSchema);

      const chunks: LanguageModelV4StreamPart[] =
        track.calls === 1
          ? [
              {
                type: 'tool-call',
                toolCallId: 'ask-1',
                toolName: 'ask_user_question',
                input: JSON.stringify({
                  questions: [{ question: 'What should I prioritize?' }],
                }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: '' },
                usage,
              },
            ]
          : [
              { type: 'text-start', id: 't1' },
              {
                type: 'text-delta',
                id: 't1',
                delta: JSON.stringify(prompt).includes('Deep work')
                  ? 'Prioritize deep work.'
                  : 'Missing answer.',
              },
              { type: 'text-end', id: 't1' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: '' },
                usage,
              },
            ];
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
  return { clientTools, model, track };
}

async function submitApprovalResponses(
  runtime: AgentHost,
  conversation: { chatId: string; userId: string },
  ...responses: ApprovalResponse[]
) {
  const head = (await runtime.observe(conversation).engine.getMessages()).at(
    -1,
  );
  assert.equal(head?.role, 'assistant');
  const byToolCallId = new Map(
    responses.map((response) => [response.toolCallId, response]),
  );
  const message: UIMessage & { role: 'assistant' } = {
    ...head,
    role: 'assistant',
    parts: head.parts.map((part) => {
      if (!isToolUIPart(part) || part.state !== 'approval-requested') {
        return part;
      }
      const response = byToolCallId.get(part.toolCallId);
      if (!response) return part;
      return {
        ...part,
        state: 'approval-responded',
        approval: response.approved
          ? { ...part.approval, approved: true }
          : {
              ...part.approval,
              approved: false,
              reason: response.reason,
            },
      };
    }),
  };
  return runtime.enqueue(conversation, {
    message,
    trigger: 'submit-message',
  });
}

function declaration(
  model: AgentDeclaration['model'],
  tools?: ToolSet,
): AgentDeclaration {
  return {
    name: 'test-agent',
    model,
    sandbox: buildSandbox(),
    instructions: [],
    tools,
  };
}

/** Fails the first parked-turn revival that reaches the queue. */
class FailOnceResumeParkedQueue extends TurnQueue {
  readonly #inner: TurnQueue;
  readonly #faults = [new Error('simulated parked-turn revival outage')];

  constructor(inner: TurnQueue) {
    super();
    this.#inner = inner;
  }

  override push(turn: TurnRef) {
    return this.#inner.push(turn);
  }

  override getTurnActivity(conversation: Pick<TurnRef, 'chatId' | 'userId'>) {
    return this.#inner.getTurnActivity(conversation);
  }

  override getCurrentTurn(conversation: Pick<TurnRef, 'chatId' | 'userId'>) {
    return this.#inner.getCurrentTurn(conversation);
  }

  override cancel(streamId: string) {
    return this.#inner.cancel(streamId);
  }

  override consume(...args: Parameters<TurnQueue['consume']>) {
    return this.#inner.consume(...args);
  }

  override async resumeParked(chatId: string): Promise<void> {
    const fault = this.#faults.shift();
    if (fault) throw fault;
    await this.#inner.resumeParked(chatId);
  }

  override forget(conversation: Pick<TurnRef, 'chatId' | 'userId'>) {
    return this.#inner.forget(conversation);
  }

  override isLost(streamId: string, queuedSince: number) {
    return this.#inner.isLost(streamId, queuedSince);
  }
}

interface Composition {
  definitions: readonly AgentPluginDefinition[];
  bindings?: readonly AgentPluginBinding[];
}

async function harness(
  model: AgentDeclaration['model'],
  options?: {
    /** Wraps the real queue; the runtime uses the returned one. */
    queueFactory?: (queue: PgBossTurnQueue) => TurnQueue;
    runtime?: (infrastructure: {
      boss: PgBoss;
    }) => Partial<Awaited<ReturnType<AgentStack>>>;
    declaration?: AgentDeclaration;
    composition?: (infrastructure: {
      boss: PgBoss;
      database: PGlite;
    }) => PromiseLike<Composition> | Composition;
  },
) {
  await using resources = new AsyncDisposableStack();
  const pglite = resources.adopt(new PGlite(), (database) => database.close());
  const store = new InMemoryContextStore();
  const boss = resources.adopt(
    new PgBoss({
      db: fromPglite(pglite),
      backend: 'pglite',
      maintenanceIntervalSeconds: 1,
    }),
    (value) => value.stop({ graceful: false }),
  );
  boss.on('error', () => {});
  await boss.start();
  const queue = await PgBossTurnQueue.create(boss, {
    pollingIntervalSeconds: 0.5,
    schema: 'pgboss',
  });
  const runtimeQueue = options?.queueFactory?.(queue) ?? queue;
  const streamStore = new StreamStore(
    new SqliteDatabase(resources.use(open(':memory:'))),
  );
  const streams = streamsFor(streamStore);
  const mailboxStore = new SqliteMailboxStore(
    resources.use(installed(SqliteMailboxStore.declaration)),
  );
  const composition = await options?.composition?.({ boss, database: pglite });
  const root = options?.declaration ?? declaration(model);
  const runtimeSetup = new AgentRuntime(
    composition
      ? defineAgent({
          ...root,
          plugins: [...(root.plugins ?? []), ...composition.definitions],
        })
      : root,
  );
  const stack = defineStack(async () => ({
    storage: new ControlledAgentStorage({
      store,
      streams,
      queue: runtimeQueue,
      mailboxStore,
    }),
    clock: globalThis,
    ...(composition?.bindings ? { bindings: composition.bindings } : {}),
    ...options?.runtime?.({ boss }),
  }));
  const runtime = resources.use(await runtimeSetup.initialize(stack));
  const owned = resources.move();
  return {
    runtime,
    store,
    streams,
    mailboxStore,
    database: pglite,
    streamStore,
    boss,
    queue,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

/** Installs Scheduled Tasks on the database, as a host does before the plugin starts, and binds the plugin to it. */
async function scheduleBindings(
  boss: PgBoss,
  database: PGlite,
): Promise<readonly AgentPluginBinding[]> {
  const transaction: ScheduledTaskTransaction = (operation) =>
    database.transaction((tx) => operation(fromPglite(tx)));
  await ScheduledTasks.install({ boss, transaction });
  return [
    schedulesCapabilities.boss.bind(boss),
    schedulesCapabilities.transaction.bind(transaction),
  ];
}

async function collectText(stream: ReadableStream<UIMessageChunk>) {
  let message: UIMessage | undefined;
  for await (const streamedMessage of readUIMessageStream({ stream })) {
    message = streamedMessage;
  }
  return messageText(message);
}

async function waitForStatus(
  streamStore: StreamStore<'sqlite'>,
  id: string,
  accept: string[],
  signal: AbortSignal,
) {
  return waitFor(
    async () => {
      const status = await streamStore.getStreamStatus(id);
      if (status && accept.includes(status)) return status;
      throw new Error(`timed out waiting for ${accept.join('/')} on ${id}`);
    },
    { signal, interval: 25 },
  );
}

function messageText(message: UIMessage | undefined): string {
  return (
    message?.parts
      .filter(isTextUIPart)
      .map((part) => part.text)
      .join('') ?? ''
  );
}

async function waitForConversation(
  runtime: AgentHost,
  conversation: { chatId: string; userId: string },
  predicate: (messages: UIMessage[]) => boolean,
  label: string,
  signal: AbortSignal,
): Promise<UIMessage[]> {
  return waitFor(
    async () => {
      const messages = await runtime.observe(conversation).engine.getMessages();
      if (predicate(messages)) return messages;
      throw new Error(`timed out waiting for ${label}`);
    },
    { signal, interval: 25 },
  );
}

async function waitForText(
  runtime: AgentHost,
  conversation: { chatId: string; userId: string },
  expected: string,
  signal: AbortSignal,
): Promise<void> {
  await waitForConversation(
    runtime,
    conversation,
    (messages) =>
      messages.some((message) => messageText(message).includes(expected)),
    `"${expected}"`,
    signal,
  );
}

describe('zukhruf runtime — host sessions', () => {
  it('creates, describes, resumes, and cancels a session before a worker starts', async () => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    const model = scriptedModel(track);
    await using h = await harness(model);
    const conversation = { chatId: 'http-session', userId: 'user-1' };

    assert.equal(await h.runtime.sessionExists(conversation), false);
    await h.runtime.createSession(conversation);
    assert.equal(await h.runtime.sessionExists(conversation), true);
    assert.equal(
      await h.runtime.sessionExists({ ...conversation, userId: 'user-2' }),
      false,
    );
    assert.deepEqual(h.runtime.info, {
      root: 'test-agent',
      agents: [
        {
          name: 'test-agent',
          model: { provider: model.provider, modelId: model.modelId },
          tools: [
            'bash',
            'followup_task',
            'interrupt_agent',
            'list_agents',
            'readFile',
            'send_message',
            'spawn_agent',
            'wait_agent',
            'writeFile',
          ],
          subagents: [],
        },
      ],
    });

    const pending = await h.runtime.enqueue(
      conversation,
      userTurn('message-1', 'hello'),
    );
    assert.deepEqual(await h.runtime.observe(conversation).status(pending.id), {
      status: 'queued',
      startedAt: null,
      finishedAt: null,
      error: null,
    });
    assert.ok(await h.runtime.observe(conversation).resume());
    await h.runtime.observe(conversation).cancel();
    assert.equal(await h.streamStore.getStreamStatus(pending.id), 'cancelled');
    assert.equal(
      (await h.runtime.observe(conversation).status(pending.id))?.status,
      'cancelled',
    );
  });

  it('runs scheduled prompts in fresh, idempotent root sessions', async (t) => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    let scheduled: ReturnType<typeof schedules> | undefined;
    await using h = await harness(slowModel(track), {
      composition: async ({ boss, database }) => {
        scheduled = schedules({
          queue: `scheduled-runtime-${crypto.randomUUID()}`,
          reconciliationIntervalMs: 50,
          workerOptions: { pollingIntervalSeconds: 0.5 },
        });
        return {
          definitions: [scheduled],
          bindings: await scheduleBindings(boss, database),
        };
      },
    });
    assert.ok(scheduled);
    const scheduleControl = h.runtime.plugin(scheduled);
    const cancelledTask = await scheduleControl.create('user-1', {
      idempotencyKey: 'cancelled-task',
      name: 'Cancelled task',
      prompt: 'do not run',
      recurrence: '0 9 * * 1',
      timezone: 'Asia/Amman',
      executionConfig: {},
    });
    const completedTask = await scheduleControl.create('user-1', {
      idempotencyKey: 'completed-task',
      name: 'Completed task',
      prompt: 'prepare the report',
      recurrence: '0 9 * * 1',
      timezone: 'Asia/Amman',
      executionConfig: {},
    });
    await using _worker = await h.runtime.work();

    const cancelled = await scheduleControl.runNow(
      'user-1',
      cancelledTask.id,
      'cancelled-run',
    );
    await waitFor(
      async () => {
        assert.equal(
          (await scheduleControl.getRun('user-1', cancelled.id)).status,
          'running',
        );
      },
      { signal: t.signal, interval: 25 },
    );
    assert.deepEqual(
      await scheduleControl.cancelRun('user-1', cancelled.id),
      await scheduleControl.cancelRun('user-1', cancelled.id),
    );
    assert.equal(
      (await scheduleControl.getRun('user-1', cancelled.id)).status,
      'cancelled',
    );

    const launched = await scheduleControl.runNow(
      'user-1',
      completedTask.id,
      'completed-run',
    );
    assert.deepEqual(
      await scheduleControl.runNow('user-1', completedTask.id, 'completed-run'),
      launched,
    );
    const completed = await waitFor(
      async () => {
        const execution = await scheduleControl.getRun('user-1', launched.id);
        if (execution.status !== 'completed') {
          throw new Error(`scheduled execution is ${execution.status}`);
        }
        return execution;
      },
      { signal: t.signal, interval: 25 },
    );
    assert.equal(completed.error, null);
    assert.equal(
      await h.runtime.sessionExists({
        chatId: launched.id,
        userId: 'user-1',
      }),
      true,
    );
  });

  it('runs a scheduled prompt in an existing conversation', async (t) => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    let scheduled: ReturnType<typeof schedules> | undefined;
    await using h = await harness(scriptedModel(track), {
      composition: async ({ boss, database }) => {
        scheduled = schedules({
          queue: `scheduled-existing-${crypto.randomUUID()}`,
          reconciliationIntervalMs: 50,
          workerOptions: { pollingIntervalSeconds: 0.5 },
        });
        return {
          definitions: [scheduled],
          bindings: await scheduleBindings(boss, database),
        };
      },
    });
    assert.ok(scheduled);
    const scheduleControl = h.runtime.plugin(scheduled);
    const conversation = { chatId: 'existing-chat', userId: 'user-1' };
    await using _worker = await h.runtime.work();
    await collectText(
      (
        await h.runtime.enqueue(
          conversation,
          userTurn('existing-turn', 'existing context'),
        )
      ).stream,
    );
    const task = await scheduleControl.create('user-1', {
      idempotencyKey: 'existing-conversation-task',
      name: 'Existing conversation task',
      prompt: 'scheduled follow-up',
      recurrence: '0 9 * * 1',
      timezone: 'Asia/Amman',
      executionConfig: {
        target: { kind: 'existing-conversation', chatId: conversation.chatId },
      },
    });

    const launched = await scheduleControl.runNow(
      'user-1',
      task.id,
      'existing-conversation-run',
    );
    await waitFor(
      async () => {
        assert.equal(
          (await scheduleControl.getRun('user-1', launched.id)).status,
          'completed',
        );
      },
      { signal: t.signal, interval: 25 },
    );

    assert.deepEqual(track.calls, ['existing context', 'scheduled follow-up']);
    assert.equal(
      await h.runtime.sessionExists({
        chatId: launched.id,
        userId: 'user-1',
      }),
      false,
    );
    assert.equal(
      (await h.runtime.observe(conversation).engine.getMessages()).length,
      4,
    );
  });

  it('fails a scheduled task that requires interactive approval', async (t) => {
    const { track, agent, model } = approvalSetup();
    let scheduled: ReturnType<typeof schedules> | undefined;
    await using h = await harness(model, {
      declaration: agent,
      composition: async ({ boss, database }) => {
        scheduled = schedules({
          queue: `scheduled-approval-${crypto.randomUUID()}`,
          reconciliationIntervalMs: 50,
          workerOptions: { pollingIntervalSeconds: 0.5 },
        });
        return {
          definitions: [scheduled],
          bindings: await scheduleBindings(boss, database),
        };
      },
    });
    assert.ok(scheduled);
    const scheduleControl = h.runtime.plugin(scheduled);
    const task = await scheduleControl.create('user-1', {
      idempotencyKey: 'approval-task',
      name: 'Approval task',
      prompt: 'send it',
      recurrence: '0 9 * * 1',
      timezone: 'Asia/Amman',
      executionConfig: {},
    });
    await using _worker = await h.runtime.work();
    const launched = await scheduleControl.runNow(
      'user-1',
      task.id,
      'approval-run',
    );
    await waitForConversation(
      h.runtime,
      { chatId: launched.id, userId: 'user-1' },
      (messages) =>
        messages
          .at(-1)
          ?.parts.some(
            (part) => isToolUIPart(part) && part.state === 'approval-requested',
          ) ?? false,
      'scheduled approval pause',
      t.signal,
    );

    const failed = await waitFor(
      async () => {
        const run = await scheduleControl.getRun('user-1', launched.id);
        if (run.status !== 'failed') {
          throw new Error(`scheduled execution is ${run.status}`);
        }
        return run;
      },
      { signal: t.signal, interval: 25 },
    );
    assert.equal(
      failed.error,
      'Scheduled execution requires interactive tool approval',
    );
    assert.equal(track.toolRuns, 0);
  });

  it('synchronizes a Markdown schedule and runs it as a fresh root task', async (t) => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-schedules-',
    );
    const file = join(directory.path, 'monday-report.md');
    await writeFile(
      file,
      `---
name: Monday report
cron: "0 9 * * 1"
timezone: Asia/Amman
---
Prepare the engineering report.
`,
    );
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    const source = scheduleFiles({
      directory: directory.path,
      ownerId: 'user-1',
    });
    let scheduled: ReturnType<typeof schedules> | undefined;
    await using h = await harness(scriptedModel(track), {
      composition: async ({ boss, database }) => {
        scheduled = schedules({
          queue: `scheduled-files-${crypto.randomUUID()}`,
          reconciliationIntervalMs: 50,
          workerOptions: { pollingIntervalSeconds: 0.5 },
          sources: [source],
        });
        return {
          definitions: [scheduled],
          bindings: await scheduleBindings(boss, database),
        };
      },
    });
    assert.ok(scheduled);
    const scheduleControl = h.runtime.plugin(scheduled);
    const [task] = await scheduleControl.list('user-1');
    assert.equal(task.name, 'Monday report');
    assert.equal(task.recurrence, '0 9 * * 1');

    await using _worker = await h.runtime.work();

    const run = await scheduleControl.runNow('user-1', task.id, 'first-run');
    await waitFor(
      async () => {
        assert.equal(
          (await scheduleControl.getRun('user-1', run.id)).status,
          'completed',
        );
      },
      { signal: t.signal, interval: 25 },
    );
    assert.deepEqual(track.calls, ['Prepare the engineering report.']);
    assert.equal(
      await h.runtime.sessionExists({ chatId: run.id, userId: 'user-1' }),
      true,
    );

    await writeFile(
      file,
      `---
cron: "30 10 * * 1"
timezone: Asia/Amman
---
Prepare the updated report.
`,
    );
    await source(scheduleControl);
    const [updated] = await scheduleControl.list('user-1');
    assert.equal(updated.id, task.id);
    assert.equal(updated.name, 'monday-report');
    assert.equal(updated.prompt, 'Prepare the updated report.');

    await unlink(file);
    await source(scheduleControl);
    assert.equal(
      (await scheduleControl.get('user-1', task.id)).status,
      'paused',
    );

    await writeFile(
      file,
      `---
cron: "30 10 * * 1"
timezone: Asia/Amman
---
Prepare the updated report.
`,
    );
    await source(scheduleControl);
    assert.equal(
      (await scheduleControl.get('user-1', task.id)).status,
      'active',
    );

    await writeFile(
      join(directory.path, 'invalid.md'),
      `---
cron: "0 9 * * 1"
---
Missing a timezone.
`,
    );
    await assert.rejects(
      source(scheduleControl),
      /Invalid schedule declaration invalid\.md/,
    );
    assert.equal(
      (await scheduleControl.get('user-1', task.id)).status,
      'active',
    );
  });

  it('blocks runtime initialization on an invalid schedule source', async () => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-invalid-schedules-',
    );
    await writeFile(
      join(directory.path, 'invalid.md'),
      `---
cron: "0 9 * * 1"
---
Missing a timezone.
`,
    );
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    let scheduled: ReturnType<typeof schedules> | undefined;
    await assert.rejects(
      harness(scriptedModel(track), {
        composition: async ({ boss, database }) => {
          scheduled = schedules({
            queue: `scheduled-invalid-${crypto.randomUUID()}`,
            reconciliationIntervalMs: 50,
            sources: [
              scheduleFiles({ directory: directory.path, ownerId: 'user-1' }),
            ],
          });
          return {
            definitions: [scheduled],
            bindings: await scheduleBindings(boss, database),
          };
        },
      }),
      /Invalid schedule declaration invalid\.md/,
    );
    assert.ok(scheduled);
    assert.deepEqual(track.calls, []);
  });
});

describe('zukhruf runtime — setup failure durability', () => {
  it('records a turn before sandbox setup fails, and the next turn sets the sandbox up again', async (t) => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    const model = scriptedModel(track);
    const agentDeclaration = declaration(model);
    let sandboxCalls = 0;
    const sandbox = buildSandbox();
    agentDeclaration.sandbox = {
      environment: sandbox.environment,
      open: async (chat) => {
        if (++sandboxCalls === 1) throw new Error('sandbox setup failed');
        return sandbox.open(chat);
      },
    };

    await using h = await harness(model, {
      declaration: agentDeclaration,
    });
    await using worker = await h.runtime.work();
    const conversation = { chatId: 'sandbox-setup-failure', userId: 'u1' };
    const failed = await h.runtime.enqueue(conversation, turn('first'));
    await waitForStatus(h.streamStore, failed.id, ['failed'], t.signal);

    const observer = h.runtime.observe(conversation);
    const messages = await observer.engine.getMessages();
    const thread = AgentThread.fromMetadata(
      conversation,
      observer.engine.chat?.metadata,
    );
    assert.equal(thread?.lastTurnId, failed.id);
    assert.deepEqual(await observer.engine.headMessage(), {
      id: failed.id,
      name: 'assistant',
    });
    assert.ok(messages.some((message) => messageText(message) === 'first'));
    assert.deepEqual(track.calls, []);

    const next = await h.runtime.enqueue(conversation, turn('second'));
    assert.equal(await collectText(next.stream), 'reply:second');
    assert.equal(sandboxCalls, 2);
  });

  it('records a turn before sandbox skill discovery fails', async (t) => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    const model = scriptedModel(track);
    const agentDeclaration = declaration(model);
    const environment = new VirtualSandboxEnvironment();
    agentDeclaration.sandbox = defineSandbox({
      open: async (chat) => {
        const backend = await environment.open(chat);
        Object.assign(backend, {
          listDirectory: () =>
            Promise.reject(new Error('skills directory unreadable')),
        });
        return backend;
      },
      resume: (chat) => environment.resume(chat),
      delete: (chat) => environment.delete(chat),
    });

    await using h = await harness(model, {
      declaration: agentDeclaration,
    });
    await using worker = await h.runtime.work();
    const conversation = { chatId: 'skill-discovery-failure', userId: 'u1' };
    const failed = await h.runtime.enqueue(conversation, turn('use a skill'));
    await waitForStatus(h.streamStore, failed.id, ['failed'], t.signal);

    const observer = h.runtime.observe(conversation);
    const messages = await observer.engine.getMessages();
    const thread = AgentThread.fromMetadata(
      conversation,
      observer.engine.chat?.metadata,
    );
    assert.equal(thread?.lastTurnId, failed.id);
    assert.deepEqual(await observer.engine.headMessage(), {
      id: failed.id,
      name: 'assistant',
    });
    assert.ok(
      messages.some((message) => messageText(message) === 'use a skill'),
    );
    assert.deepEqual(track.calls, []);
  });
});

describe('zukhruf runtime — background executor', () => {
  it('preserves disposal error ordering across queue and plugin workers', async (t) => {
    const failures = ['first', 'second', 'queue'].map(
      (name) => new Error(name),
    );
    const events: string[] = [];
    await using h = await harness(new MockLanguageModelV4({}), {
      composition: () => ({
        definitions: failures.slice(0, 2).map((failure) => ({
          name: failure.message,
          create: () => ({
            async initialize() {
              return {
                async work() {
                  return {
                    async [Symbol.asyncDispose]() {
                      events.push(failure.message);
                      throw failure;
                    },
                  };
                },
              };
            },
          }),
        })),
      }),
    });
    await using runtime = h.runtime;
    t.mock.method(h.queue, 'consume', async () => ({
      async [Symbol.asyncDispose]() {
        events.push('queue');
        throw failures[2];
      },
    }));
    const worker = await runtime.work();
    await assert.rejects(
      async () => worker[Symbol.asyncDispose](),
      (error) => {
        assert.ok(error instanceof SuppressedError);
        assert.equal(error.error, failures[0]);
        assert.ok(error.suppressed instanceof SuppressedError);
        assert.equal(error.suppressed.error, failures[1]);
        assert.equal(error.suppressed.suppressed, failures[2]);
        return true;
      },
    );
    assert.deepEqual(events, ['queue', 'second', 'first']);
  });

  it('composes plugin telemetry per turn and preserves worker and runtime lifetimes', async () => {
    const events: string[] = [];
    const model = new MockLanguageModelV4({
      doStream: async () => ({ stream: buildStream(['ok']) }),
    });
    const definitions: AgentPluginDefinition[] = ['first', 'second'].map(
      (name) => ({
        name,
        create: () => ({
          runtimeContext: { [name]: name },
          async initialize() {
            events.push(`${name}:initialize`);
            return {
              async [Symbol.asyncDispose]() {
                events.push(`${name}:dispose`);
              },
              async work() {
                events.push(`${name}:work`);
                return {
                  async [Symbol.asyncDispose]() {
                    events.push(`${name}:stop`);
                  },
                };
              },
            };
          },
          telemetry(context) {
            assert.equal(context.conversation.chatId, 'plugin-lifecycle');
            assert.equal(context.agentName, 'test-agent');
            events.push(`${name}:telemetry`);
            return {
              onStart(event) {
                assert.ok('runtimeContext' in event);
                assert.equal(event.runtimeContext.first, 'first');
                assert.equal(event.runtimeContext.second, 'second');
                events.push(`${name}:start`);
              },
            };
          },
        }),
      }),
    );
    await using h = await harness(model, {
      declaration: {
        ...declaration(model),
        telemetry: { includeRuntimeContext: { first: true, second: true } },
      },
      composition: () => ({ definitions }),
    });
    await using runtime = h.runtime;
    for (let attempt = 0; attempt < 2; attempt++) {
      await using worker = await runtime.work();
      const result = await runtime.enqueue(
        { chatId: 'plugin-lifecycle', userId: 'u1' },
        turn('run plugins'),
      );
      assert.equal(await collectText(result.stream), 'ok');
    }
    assert.deepEqual(events, [
      'first:initialize',
      'second:initialize',
      'first:work',
      'second:work',
      'first:telemetry',
      'second:telemetry',
      'first:start',
      'second:start',
      'second:stop',
      'first:stop',
      'first:work',
      'second:work',
      'first:telemetry',
      'second:telemetry',
      'first:start',
      'second:start',
      'second:stop',
      'first:stop',
    ]);
    await runtime[Symbol.asyncDispose]();
    assert.deepEqual(events.slice(18), ['second:dispose', 'first:dispose']);
  });

  it('installs only the plugin skills selected by each agent', async () => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-plugin-skill-',
    );
    const schedulesSkill = join(directory.path, 'manage-schedules');
    const reviewSkill = join(directory.path, 'review-code');
    const agentsDirectory = join(directory.path, 'agents');
    await Promise.all([
      mkdir(join(schedulesSkill, 'scripts'), { recursive: true }),
      mkdir(reviewSkill),
      mkdir(agentsDirectory),
    ]);
    const schedulesSkillMd = [
      '---',
      'name: manage-schedules',
      'description: Create and maintain conversation schedules.',
      '---',
      '',
      '# Manage schedules',
    ].join('\n');
    const reviewSkillMd = [
      '---',
      'name: review-code',
      'description: Review code for correctness.',
      '---',
      '',
      '# Review code',
    ].join('\n');
    await Promise.all([
      writeFile(join(schedulesSkill, 'SKILL.md'), schedulesSkillMd),
      writeFile(
        join(schedulesSkill, 'scripts', 'validate.js'),
        'console.log("valid");',
      ),
      writeFile(join(reviewSkill, 'SKILL.md'), reviewSkillMd),
      writeFile(
        join(agentsDirectory, 'reviewer.md'),
        [
          '---',
          'name: reviewer',
          'description: Reviews code.',
          'skills:',
          '  - review-code',
          '---',
          '',
          'Review the code.',
        ].join('\n'),
      ),
    ]);

    const prompts: string[] = [];
    const backends: ChatSandbox[] = [];
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        return { stream: buildStream(['ok']) };
      },
    });
    const agentDeclaration = declaration(model);
    const environment = new VirtualSandboxEnvironment();
    agentDeclaration.sandbox = defineSandbox({
      open: async (chat) => {
        const backend = await environment.open(chat);
        backends.push(backend);
        return backend;
      },
      resume: (chat) => environment.resume(chat),
      delete: (chat) => environment.delete(chat),
    });
    agentDeclaration.skills = ['manage-schedules'];

    await using h = await harness(model, {
      declaration: agentDeclaration,
      composition: () => ({
        definitions: [
          {
            name: 'scheduling-skills',
            create: () => ({
              agents: [pathToFileURL(agentsDirectory)],
              skills: [
                pathToFileURL(schedulesSkill),
                pathToFileURL(reviewSkill),
              ],
            }),
          },
        ],
      }),
    });
    await using worker = await h.runtime.work();
    const result = await h.runtime.enqueue(
      { chatId: 'plugin-skills', userId: 'u1' },
      turn('schedule a follow-up'),
    );
    assert.equal(await collectText(result.stream), 'ok');

    await h.store.createChat({
      id: 'plugin-skills-child',
      userId: 'u1',
      metadata: {
        zukhrufTreeId: 'plugin-skills',
        zukhruf: {
          path: '/root/reviewer',
          parentChatId: 'plugin-skills',
          declarationName: 'scheduling-skills:reviewer',
        },
      },
    });
    const childResult = await h.runtime.enqueue(
      { chatId: 'plugin-skills-child', userId: 'u1' },
      turn('schedule from the child'),
    );
    assert.equal(await collectText(childResult.stream), 'ok');

    assert.equal(prompts.length, 2);
    const [rootPrompt, reviewerPrompt] = prompts;
    assert.ok(rootPrompt);
    assert.ok(reviewerPrompt);
    assert.match(rootPrompt, /Create and maintain conversation schedules/);
    assert.doesNotMatch(rootPrompt, /Review code for correctness/);
    assert.match(reviewerPrompt, /Review code for correctness/);
    assert.doesNotMatch(
      reviewerPrompt,
      /Create and maintain conversation schedules/,
    );

    const rootSandbox = backends.at(0);
    const reviewerSandbox = backends.at(1);
    assert.ok(rootSandbox);
    assert.ok(reviewerSandbox);
    assert.equal(
      await rootSandbox.readTextFile({
        path: '/workspace/skills/manage-schedules/SKILL.md',
      }),
      schedulesSkillMd,
    );
    assert.equal(
      await rootSandbox.readTextFile({
        path: '/workspace/skills/manage-schedules/scripts/validate.js',
      }),
      'console.log("valid");',
    );
    assert.equal(
      await rootSandbox.readTextFile({
        path: '/workspace/skills/review-code/SKILL.md',
      }),
      null,
    );
    assert.equal(
      await reviewerSandbox.readTextFile({
        path: '/workspace/skills/review-code/SKILL.md',
      }),
      reviewSkillMd,
    );
    assert.equal(
      await reviewerSandbox.readTextFile({
        path: '/workspace/skills/manage-schedules/SKILL.md',
      }),
      null,
    );
  });

  it('discovers explicitly uploaded sandbox skills once per conversation', async () => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-skills-',
    );
    const skillDirectory = join(directory.path, 'skills', 'forecast-sales');
    await mkdir(join(skillDirectory, 'scripts'), { recursive: true });
    const skillMd = [
      '---',
      'name: forecast-sales',
      'description: Forecast sales from historical data.',
      '---',
      '',
      '# Forecast sales',
      '',
      'Read the historical data before forecasting.',
    ].join('\n');
    await Promise.all([
      writeFile(join(skillDirectory, 'SKILL.md'), skillMd),
      writeFile(
        join(skillDirectory, 'scripts', 'forecast.js'),
        'console.log("forecast");',
      ),
    ]);

    const modelPrompts: string[] = [];
    const backends: ChatSandbox[] = [];
    let discoveryCount = 0;
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        modelPrompts.push(JSON.stringify(prompt));
        return { stream: buildStream(['ok']) };
      },
    });
    const agentDeclaration = declaration(model);
    const environment = new VirtualSandboxEnvironment();
    agentDeclaration.sandbox = defineSandbox(
      {
        open: async (chat) => {
          const backend = await environment.open(chat);
          const listDirectory = backend.listDirectory.bind(backend);
          Object.assign(backend, {
            listDirectory: (options: Parameters<typeof listDirectory>[0]) => {
              if (options.path === '/agent-workspace/skills') discoveryCount++;
              return listDirectory(options);
            },
          });
          backends.push(backend);
          return backend;
        },
        resume: (chat) => environment.resume(chat),
        delete: (chat) => environment.delete(chat),
      },
      {
        workingDirectory: '/agent-workspace',
        uploadDirectory: {
          source: directory.path,
          include: 'skills/**/*',
        },
      },
    );

    await using h = await harness(model, {
      declaration: agentDeclaration,
    });
    await using worker = await h.runtime.work();
    const conversation = { chatId: 'native-skills', userId: 'u1' };
    const first = await h.runtime.enqueue(
      conversation,
      turn('forecast next quarter'),
    );
    assert.equal(await collectText(first.stream), 'ok');

    const second = await h.runtime.enqueue(
      conversation,
      turn('forecast the following quarter'),
    );
    assert.equal(await collectText(second.stream), 'ok');

    assert.equal(modelPrompts.length, 2);
    for (const prompt of modelPrompts) {
      assert.match(prompt, /<skills_instructions>/);
      assert.match(prompt, /Forecast sales from historical data/);
      assert.match(prompt, /skills\/forecast-sales\/SKILL\.md/);
    }
    // The turns of one conversation share one sandbox.
    assert.equal(backends.length, 1);
    for (const backend of backends) {
      assert.equal(
        await backend.readTextFile({
          path: '/agent-workspace/skills/forecast-sales/SKILL.md',
        }),
        skillMd,
      );
      assert.equal(
        await backend.readTextFile({
          path: '/agent-workspace/skills/forecast-sales/scripts/forecast.js',
        }),
        'console.log("forecast");',
      );
    }
    assert.equal(discoveryCount, 1);
  });

  it('discovers skills already installed in the configured sandbox', async () => {
    const skillMd = [
      '---',
      'name: preinstalled',
      'description: Use a skill installed by the sandbox provider.',
      '---',
      '',
      '# Preinstalled',
    ].join('\n');
    const modelPrompts: string[] = [];
    let discoveryCount = 0;
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        modelPrompts.push(JSON.stringify(prompt));
        return { stream: buildStream(['ok']) };
      },
    });
    const agentDeclaration = declaration(model);
    const environment = new VirtualSandboxEnvironment();
    agentDeclaration.sandbox = defineSandbox({
      open: async (chat) => {
        const backend = await environment.open(chat);
        await backend.writeTextFile({
          path: '/workspace/skills/preinstalled/SKILL.md',
          content: skillMd,
        });
        const listDirectory = backend.listDirectory.bind(backend);
        Object.assign(backend, {
          listDirectory: (options: Parameters<typeof listDirectory>[0]) => {
            if (options.path === '/workspace/skills') discoveryCount++;
            return listDirectory(options);
          },
        });
        return backend;
      },
      resume: (chat) => environment.resume(chat),
      delete: (chat) => environment.delete(chat),
    });

    await using h = await harness(model, {
      declaration: agentDeclaration,
    });
    await using worker = await h.runtime.work();
    const conversation = { chatId: 'preinstalled-skills', userId: 'u1' };
    const answers = async (input: string) => {
      const result = await h.runtime.enqueue(conversation, turn(input));
      assert.equal(await collectText(result.stream), 'ok');
    };
    await answers('use the skill');
    await answers('use it again');

    assert.equal(discoveryCount, 1);
    assert.equal(modelPrompts.length, 2);
    for (const prompt of modelPrompts) {
      assert.match(prompt, /<skills_instructions>/);
      assert.match(prompt, /Use a skill installed by the sandbox provider/);
      assert.match(prompt, /skills\/preinstalled\/SKILL\.md/);
    }
  });

  it('answers without skills when the sandbox has no skills directory', async () => {
    const modelPrompts: string[] = [];
    let discoveryCount = 0;
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        modelPrompts.push(JSON.stringify(prompt));
        return { stream: buildStream(['ok']) };
      },
    });
    const agentDeclaration = declaration(model);
    const environment = new VirtualSandboxEnvironment();
    agentDeclaration.sandbox = defineSandbox({
      open: async (chat) => {
        const backend = await environment.open(chat);
        const listDirectory = backend.listDirectory.bind(backend);
        Object.assign(backend, {
          listDirectory: (options: Parameters<typeof listDirectory>[0]) => {
            if (options.path === '/workspace/skills') discoveryCount++;
            return listDirectory(options);
          },
        });
        return backend;
      },
      resume: (chat) => environment.resume(chat),
      delete: (chat) => environment.delete(chat),
    });

    await using h = await harness(model, {
      declaration: agentDeclaration,
    });
    await using worker = await h.runtime.work();
    const result = await h.runtime.enqueue(
      { chatId: 'no-skills-directory', userId: 'u1' },
      turn('hello'),
    );

    assert.equal(await collectText(result.stream), 'ok');
    assert.equal(discoveryCount, 1);
    assert.equal(modelPrompts.length, 1);
    assert.doesNotMatch(modelPrompts[0], /<skills_instructions>/);
  });

  it('resolves sandbox-bound instruction fragments with the sandbox that the turns of one chat share', async () => {
    const modelPrompts: string[] = [];
    let sandboxCount = 0;
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        modelPrompts.push(JSON.stringify(prompt));
        return { stream: buildStream(['ok']) };
      },
    });
    const agentDeclaration = declaration(model);
    const environment = new VirtualSandboxEnvironment();
    agentDeclaration.sandbox = {
      environment,
      open: async (chat) => {
        const backend = await environment.open(chat);
        await backend.writeTextFile({
          path: '/workspace/README.md',
          content: `sandbox-${++sandboxCount}`,
        });
        return createBashTool({ sandbox: backend });
      },
    };
    agentDeclaration.instructions = [
      fragment('files', async ({ sandbox }) => {
        assert.ok(sandbox);
        return sandbox.sandbox.readTextFile({ path: '/workspace/README.md' });
      }),
    ];

    await using h = await harness(model, {
      declaration: agentDeclaration,
    });
    await using worker = await h.runtime.work();
    const result = await h.runtime.enqueue(
      { chatId: 'sandbox-instructions', userId: 'u1' },
      turn('hi'),
    );

    assert.equal(await collectText(result.stream), 'ok');
    const second = await h.runtime.enqueue(
      { chatId: 'sandbox-instructions', userId: 'u1' },
      turn('again'),
    );
    assert.equal(await collectText(second.stream), 'ok');
    assert.match(modelPrompts[0], /sandbox-1/);
    assert.match(modelPrompts[1], /sandbox-1/);
    assert.equal(sandboxCount, 1);
  });

  it('folds a declaration user reminder into the first model prompt only', async () => {
    const modelInputs: string[] = [];
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        modelInputs.push(lastUserText(prompt));
        return { stream: buildStream(['ok']) };
      },
    });
    const agentDeclaration = defineAgent({
      ...declaration(model),
      instructions: [
        reminder('DECLARATION_REMINDER', {
          target: 'user',
          when: once('declaration-reminder'),
        }),
      ],
    });

    await using h = await harness(model, {
      declaration: agentDeclaration,
    });
    await using worker = await h.runtime.work();
    const conversation = { chatId: 'declaration-reminder', userId: 'u1' };
    const answers = async (input: string) => {
      const result = await h.runtime.enqueue(conversation, turn(input));
      assert.equal(await collectText(result.stream), 'ok');
    };

    await answers('first');
    await answers('second');

    assert.equal(modelInputs.length, 2);
    assert.match(modelInputs[0], /DECLARATION_REMINDER/);
    assert.doesNotMatch(modelInputs[1], /DECLARATION_REMINDER/);
  });

  it('a detached reader reconnects via resume() and receives the full turn', async () => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(scriptedModel(track));
    await using _worker = await h.runtime.work();

    const conversation = { chatId: 'c1', userId: 'u1' };
    const { id, stream } = await h.runtime.enqueue(conversation, turn('hi'));

    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();

    const resumed = await h.runtime.observe(conversation).resume();
    assert.ok(resumed, 'resume() should return the in-flight/finished turn');
    const text = await collectText(resumed);
    assert.equal(text, 'reply:hi');

    assert.equal(await h.streamStore.getStreamStatus(id), 'completed');

    const messages = await h.runtime.observe(conversation).engine.getMessages();
    const committed = messages.find((m) => m.id === id);
    assert.ok(committed, 'assistant message committed to the chain');
    const committedText = committed.parts
      .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
      .map((p) => p.text)
      .join('');
    assert.equal(committedText, 'reply:hi');
  });

  it('reconnects over HTTP after an in-turn reminder splits the assistant response', async () => {
    let calls = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        calls++;
        const chunks: LanguageModelV4StreamPart[] =
          calls === 1
            ? [
                {
                  type: 'tool-call',
                  toolCallId: 'lookup-1',
                  toolName: 'lookup',
                  input: '{}',
                },
                {
                  type: 'finish',
                  finishReason: { unified: 'tool-calls', raw: '' },
                  usage,
                },
              ]
            : [
                { type: 'text-start', id: 't1' },
                { type: 'text-delta', id: 't1', delta: 'done' },
                { type: 'text-end', id: 't1' },
                {
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: '' },
                  usage,
                },
              ];
        return { stream: simulateReadableStream({ chunks }) };
      },
    });
    const agentDeclaration = defineAgent({
      ...declaration(model, {
        lookup: defineTool({
          description: 'Look up a value.',
          inputSchema: z.object({}),
          execute: async () => 'found',
        }),
      }),
      instructions: [
        reminder('REVIEW', {
          when: once('resume-after-reminder'),
          target: 'steer',
        }),
      ],
    });
    await using h = await harness(model, {
      declaration: agentDeclaration,
    });
    await using worker = await h.runtime.work();
    const conversation = { chatId: crypto.randomUUID(), userId: 'user-1' };
    const result = await h.runtime.enqueue(conversation, turn('look it up'));
    await collectText(result.stream);
    assert.equal(calls, 2);

    const app = new Hono<HttpEnv>();
    app.use('/zukhruf/v1/*', (context, next) => {
      context.set('userId', conversation.userId);
      return next();
    });
    app.route('/zukhruf/v1', http(h.runtime));

    const response = await app.request(
      `/zukhruf/v1/session/${conversation.chatId}/stream`,
    );
    assert.equal(response.status, 200);
    assert.ok(response.body);
    await response.body.cancel();
  });

  it('resume() returns null when no turn has started', async () => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(scriptedModel(track));
    assert.equal(
      await h.runtime.observe({ chatId: 'c2', userId: 'u1' }).resume(),
      null,
    );
  });

  it('cancel() transitions the in-flight stream to cancelled', async (t) => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(slowModel(track));
    await using _worker = await h.runtime.work();

    const conversation = { chatId: 'c3', userId: 'u1' };
    const { id, stream } = await h.runtime.enqueue(conversation, turn('go'));
    await waitForStatus(h.streamStore, id, ['running'], t.signal);
    await h.runtime.observe(conversation).cancel();
    await collectText(stream);
    assert.equal(await h.streamStore.getStreamStatus(id), 'cancelled');
  });

  it('cancel() after completion does not overwrite the terminal status', async () => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(scriptedModel(track));
    await using _worker = await h.runtime.work();

    const conversation = { chatId: 'c4', userId: 'u1' };
    const { id, stream } = await h.runtime.enqueue(conversation, turn('hi'));
    await collectText(stream);
    assert.equal(await h.streamStore.getStreamStatus(id), 'completed');
    await h.runtime.observe(conversation).cancel();
    assert.equal(await h.streamStore.getStreamStatus(id), 'completed');
  });

  it('turns in the same chat run strictly FIFO, one at a time', async (t) => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    const gate: PromiseWithResolvers<void> = Promise.withResolvers();
    await using h = await harness(scriptedModel(track, { gate }));
    await using _worker = await h.runtime.work({ concurrency: 2 });

    const conversation = { chatId: 'c5', userId: 'u1' };
    const first = await h.runtime.enqueue(conversation, turn('gate-wait one'));
    const second = await h.runtime.enqueue(conversation, turn('two'));
    const replies = Promise.all([
      collectText(first.stream),
      collectText(second.stream),
    ]);
    await waitFor(() => assert.equal(track.active, 1), { signal: t.signal });
    // The free worker polls while the first turn holds its stream open.
    await deliveredLater(h.boss, 1, t.signal);
    gate.resolve();

    const [a, b] = await replies;
    assert.equal(a, 'opened reply:gate-wait one');
    assert.equal(b, 'reply:two');
    assert.equal(track.maxActive, 1, 'never two active turns in one chat');
    assert.deepStrictEqual(track.calls, ['gate-wait one', 'two']);

    const messages = await h.runtime.observe(conversation).engine.getMessages();
    const texts = messages.map((m) =>
      m.parts
        .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
        .map((p) => p.text)
        .join(''),
    );
    assert.deepStrictEqual(texts, [
      'gate-wait one',
      'opened reply:gate-wait one',
      'two',
      'reply:two',
    ]);
  });

  it('preserves a complete user UIMessage through the queue and context store', async () => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(scriptedModel(track));
    await using _worker = await h.runtime.work();

    const conversation = { chatId: 'rich-message', userId: 'u1' };
    const message: UIMessage & { role: 'user' } = {
      id: 'rich-message-1',
      role: 'user',
      parts: [
        { type: 'text', text: 'Read the attachment' },
        {
          type: 'file',
          mediaType: 'text/plain',
          filename: 'note.txt',
          url: 'data:text/plain;base64,bm90ZQ==',
        },
      ],
      metadata: { locale: { language: 'Arabic' } },
    };

    const result = await h.runtime.enqueue(conversation, {
      message,
      trigger: 'submit-message',
    });
    await collectText(result.stream);

    const messages = await h.runtime.observe(conversation).engine.getMessages();
    assert.deepEqual(messages[0], message);
  });

  it('regenerates from the existing user message on the same stream', async () => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(scriptedModel(track));
    await using _worker = await h.runtime.work();

    const conversation = { chatId: 'regenerate', userId: 'u1' };
    const request = turn('try again');
    const first = await h.runtime.enqueue(conversation, request);
    assert.equal(await collectText(first.stream), 'reply:try again');

    const regenerated = await h.runtime.enqueue(conversation, {
      message: request.message,
      trigger: 'regenerate-message',
    });
    assert.equal(regenerated.id, first.id);
    const regeneratedText = await collectText(regenerated.stream);
    assert.equal(
      regeneratedText,
      'reply:try again',
      JSON.stringify(await h.streamStore.getStream(regenerated.id)),
    );
    assert.deepEqual(track.calls, ['try again', 'try again']);

    const messages = await h.runtime.observe(conversation).engine.getMessages();
    assert.equal(messages.length, 2);
    assert.deepEqual(messages[0], request.message);
  });

  it('continues from a complete assistant UIMessage on the same stream', async () => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(scriptedModel(track));
    await using _worker = await h.runtime.work();

    const conversation = { chatId: 'assistant-continuation', userId: 'u1' };
    const first = await h.runtime.enqueue(conversation, turn('continue'));
    assert.equal(await collectText(first.stream), 'reply:continue');

    const message: UIMessage & { role: 'assistant' } = {
      id: first.id,
      role: 'assistant',
      parts: [{ type: 'text', text: 'Client supplied continuation' }],
      metadata: { clientState: 'ready' },
    };
    const continued = await h.runtime.enqueue(conversation, {
      message,
      trigger: 'submit-message',
    });

    assert.equal(continued.id, first.id);
    assert.equal(await collectText(continued.stream), 'reply:continue');
    assert.deepEqual(track.calls, ['continue', 'continue']);
    const head = (
      await h.runtime.observe(conversation).engine.getMessages()
    ).at(-1);
    assert.ok(head);
    assert.equal(head.id, first.id);
    assert.equal(
      z.looseObject({ clientState: z.string() }).parse(head.metadata)
        .clientState,
      'ready',
    );
  });

  it('turns in different chats run concurrently', async () => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    const gate: PromiseWithResolvers<void> = Promise.withResolvers();
    await using h = await harness(scriptedModel(track, { gate }));
    await using _worker = await h.runtime.work({ concurrency: 2 });

    const waiting = await h.runtime.enqueue(
      { chatId: 'c6a', userId: 'u1' },
      turn('gate-wait'),
    );
    const opening = await h.runtime.enqueue(
      { chatId: 'c6b', userId: 'u1' },
      turn('gate-open'),
    );

    const [a, b] = await Promise.all([
      collectText(waiting.stream),
      collectText(opening.stream),
    ]);
    assert.equal(
      a,
      'opened reply:gate-wait',
      'first turn finished only after the second started — chats overlap',
    );
    assert.equal(b, 'reply:gate-open');
  });

  it('cancel of a lone queued question records the question and the turn_aborted marker, and never runs it', async () => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(scriptedModel(track));

    const conversation = { chatId: 'c7', userId: 'u1' };
    const { id, stream } = await h.runtime.enqueue(conversation, turn('never'));
    await h.runtime.observe(conversation).cancel(id);
    assert.equal(await h.streamStore.getStreamStatus(id), 'cancelled');

    await using _worker = await h.runtime.work();

    await collectText(stream);
    // The worker claims the oldest job first, so it runs this turn after any older one.
    const later = await h.runtime.enqueue(
      { chatId: 'c7-later', userId: 'u1' },
      turn('later'),
    );
    assert.equal(await collectText(later.stream), 'reply:later');

    assert.equal(await h.streamStore.getStreamStatus(id), 'cancelled');
    assert.deepStrictEqual(
      track.calls,
      ['later'],
      'model never invoked for the cancelled turn',
    );
    assert.deepStrictEqual(
      storedConversation(
        await h.runtime.observe(conversation).engine.getMessages(),
      ),
      [
        { role: 'user', content: ['never'] },
        { role: 'user', content: [TURN_ABORTED] },
      ],
    );
  });

  it('host cancel removes the queued turn and preserves its successor', async () => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(scriptedModel(track));

    const conversation = { chatId: 'host-cancel-queued', userId: 'u1' };
    const cancelled = await h.runtime.enqueue(conversation, turn('cancel me'));
    const successor = await h.runtime.enqueue(conversation, turn('keep me'));

    await h.runtime.observe(conversation).cancel(cancelled.id);

    assert.equal(
      await h.streamStore.getStreamStatus(cancelled.id),
      'cancelled',
    );
    assert.equal(
      (await h.queue.getCurrentTurn(conversation))?.streamId,
      successor.id,
      'only the cancelled stream receipts are removed',
    );
    assert.equal(await h.streamStore.getStreamStatus(successor.id), 'queued');
  });

  it('enqueue is idempotent on the message id — duplicates reattach, never re-run', async () => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(scriptedModel(track));
    await using _worker = await h.runtime.work();

    const conversation = { chatId: 'c9', userId: 'u1' };
    const ask = turn('once');

    const first = await h.runtime.enqueue(conversation, ask);
    const duplicate = await h.runtime.enqueue(conversation, ask);
    assert.equal(duplicate.id, first.id);

    const [a, b] = await Promise.all([
      collectText(first.stream),
      collectText(duplicate.stream),
    ]);
    assert.equal(a, 'reply:once');
    assert.equal(b, 'reply:once');
    assert.deepStrictEqual(track.calls, ['once'], 'model ran exactly once');

    const resubmit = await h.runtime.enqueue(conversation, ask);
    const text = await collectText(resubmit.stream);
    assert.equal(text, 'reply:once', 'post-completion resubmit replays');
    await assert.rejects(
      h.runtime.enqueue(
        conversation,
        userTurn(ask.message.id, 'a different input under the same id'),
      ),
      { name: 'MessageIdReusedError', messageId: ask.message.id },
    );
    assert.deepStrictEqual(
      track.calls,
      ['once'],
      'still exactly one run — a reused id for other input is refused',
    );

    const messages = await h.runtime.observe(conversation).engine.getMessages();
    assert.equal(messages.length, 2, 'one user message + one assistant reply');
  });

  it('committed turns leave no jobs behind (commit-GC end-to-end)', async (t) => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(scriptedModel(track));
    await using _worker = await h.runtime.work();

    const conversation = { chatId: 'gc1', userId: 'u1' };
    await collectText(
      (await h.runtime.enqueue(conversation, turn('one'))).stream,
    );
    await collectText(
      (await h.runtime.enqueue(conversation, turn('two'))).stream,
    );

    await waitFor(
      async () => {
        const jobs = await h.boss.findJobs(h.queue.queue, { key: 'gc1' });
        assert.deepStrictEqual(
          jobs.map((j) => j.state),
          [],
          'both turns committed and their jobs were deleted — the queue does not accumulate',
        );
      },
      { interval: 20, signal: t.signal },
    );
  });

  it('enqueue rejects a missing message id', async () => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(scriptedModel(track));
    await assert.rejects(
      h.runtime.enqueue({ chatId: 'c10', userId: 'u1' }, userTurn('', 'hi')),
      /message id is required/,
    );
  });

  it('a tool call that needs user approval pauses the turn: stream completes, chain head carries the pending approval', async () => {
    const { track, agent, model } = approvalSetup();
    await using h = await harness(model, { declaration: agent });
    await using _worker = await h.runtime.work();

    const conversation = { chatId: 'a1', userId: 'u1' };
    const { id, stream } = await h.runtime.enqueue(
      conversation,
      turn('send it'),
    );
    const text = await collectText(stream);

    assert.equal(text, 'working ');
    assert.equal(await h.streamStore.getStreamStatus(id), 'completed');
    const { head, part } = await pausedToolCall(h.runtime, conversation);
    assert.equal(head.id, id, 'paused assistant IS the turn');
    assert.equal(part.state, 'approval-requested');
    assert.equal(track.toolRuns, 0, 'tool did not execute');
  });

  it('continues a client tool output through the assistant message', async (t) => {
    const { clientTools, model, track } = clientToolSetup();
    await using h = await harness(model);
    await using _worker = await h.runtime.work();
    const conversation = { chatId: 'client-tool', userId: 'u1' };
    const ask = await h.runtime.enqueue(conversation, {
      ...turn('Help me prioritize'),
      tools: clientTools,
    });
    assert.equal(await collectText(ask.stream), '');
    const { head, part } = await pausedToolCall(h.runtime, conversation);
    assert.equal(part.state, 'input-available');

    const message: UIMessage & { role: 'assistant' } = {
      ...head,
      role: 'assistant',
      parts: head.parts.map((candidate) =>
        isToolUIPart(candidate) &&
        candidate.state === 'input-available' &&
        candidate.toolCallId === part.toolCallId
          ? {
              ...candidate,
              state: 'output-available' as const,
              output: {
                answers: [
                  {
                    type: 'choice',
                    question: 'What should I prioritize?',
                    multiSelect: false,
                    choice: { label: 'Deep work', value: 'deep-work' },
                  },
                ],
              },
            }
          : candidate,
      ),
    };
    const resumed = await h.runtime.enqueue(conversation, {
      message,
      tools: clientTools,
      trigger: 'submit-message',
    });
    assert.equal(resumed.id, ask.id, 'continuation reuses the turn id');
    await waitForText(
      h.runtime,
      conversation,
      'Prioritize deep work.',
      t.signal,
    );
    assert.equal(track.calls, 2, 'the client result triggers one continuation');
  });

  it('injects the element catalog, streams whole elements, and keeps a durable snapshot', async (t) => {
    const elements = [
      {
        name: 'followup',
        description: 'Suggest a follow-up question',
        allowedAttributes: ['question'],
      },
    ];
    const prompts: string[] = [];
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        const call = prompts.length;
        const chunks: LanguageModelV4StreamPart[] =
          call === 1
            ? [
                { type: 'text-start', id: 't1' },
                { type: 'text-delta', id: 't1', delta: 'Answer. <followup ' },
                {
                  type: 'text-delta',
                  id: 't1',
                  delta: 'question="What next?"',
                },
                { type: 'text-delta', id: 't1', delta: ' /> done ' },
                { type: 'text-end', id: 't1' },
                {
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: '' },
                  usage,
                },
              ]
            : [
                { type: 'text-start', id: 't1' },
                {
                  type: 'text-delta',
                  id: 't1',
                  delta: call === 2 ? 'Second reply. ' : 'Third reply. ',
                },
                { type: 'text-end', id: 't1' },
                {
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: '' },
                  usage,
                },
              ];
        return { stream: simulateReadableStream({ chunks }) };
      },
    });
    await using h = await harness(model);
    await using _worker = await h.runtime.work();
    const conversation = { chatId: 'elements-chat', userId: 'u1' };

    const first = await h.runtime.enqueue(conversation, {
      ...turn('Hi'),
      elements,
    });
    const deltas: string[] = [];
    for await (const part of first.stream) {
      if (part.type === 'text-delta') deltas.push(part.delta);
    }
    for (const delta of deltas) {
      assert.equal(
        delta.includes('<followup'),
        delta.includes('/>'),
        `partial element leaked to the stream: ${JSON.stringify(delta)}`,
      );
    }
    assert.ok(
      deltas.includes('<followup question="What next?" />'),
      'the element arrives as one whole chunk',
    );
    assert.match(prompts[0], /Never invent elements/);
    assert.match(prompts[0], /followup/);

    const second = await h.runtime.enqueue(conversation, turn('And then?'));
    assert.notEqual(second.id, first.id);
    await waitForText(h.runtime, conversation, 'Second reply.', t.signal);
    assert.match(
      prompts[1],
      /Never invent elements/,
      'a turn without elements inherits the durable catalog snapshot',
    );
    const snapshot = await h.store.getChat(conversation.chatId);
    assert.deepEqual(
      elementsMetadataSchema.parse(snapshot?.metadata).zukhruf.elements,
      elements,
    );

    await h.runtime.enqueue(conversation, { ...turn('Bye'), elements: [] });
    await waitForText(h.runtime, conversation, 'Third reply.', t.signal);
    assert.doesNotMatch(
      prompts[2],
      /Never invent elements/,
      'an explicit empty catalog clears the snapshot',
    );
    const cleared = await h.store.getChat(conversation.chatId);
    assert.deepEqual(
      elementsMetadataSchema.parse(cleared?.metadata).zukhruf.elements,
      [],
    );
  });

  it('continues an AI SDK approval response through the assistant message', async (t) => {
    const { track, agent, model } = approvalSetup();
    await using h = await harness(model, { declaration: agent });
    await using _worker = await h.runtime.work();

    const conversation = { chatId: 'a2', userId: 'u1' };
    const ask = await h.runtime.enqueue(conversation, turn('send it'));
    await collectText(ask.stream);
    const { part } = await pausedToolCall(h.runtime, conversation);

    const resumed = await submitApprovalResponses(h.runtime, conversation, {
      toolCallId: part.toolCallId,
      approved: true,
    });
    assert.equal(resumed.id, ask.id, 'continuation reuses the turn id');
    await waitForText(h.runtime, conversation, 'done:send it', t.signal);

    assert.equal(track.toolRuns, 1, 'tool executed exactly once');
    const messages = await h.runtime.observe(conversation).engine.getMessages();
    assert.equal(messages.length, 2, 'one user + ONE assistant message');
    const final = messages.at(-1);
    assert.ok(final);
    const toolPart = final.parts.find(isToolUIPart);
    assert.ok(toolPart);
    assert.equal(toolPart.state, 'output-available');
    assert.equal(toolPart.output, 'sent:a@b.c');
    assert.equal(await h.streamStore.getStreamStatus(ask.id), 'completed');
  });

  it('native tool concurrency and timeout apply through queued runtime turns', async () => {
    let active = 0;
    let maxActive = 0;
    let slowAborted = false;
    const completed: number[] = [];
    const model: MockLanguageModelV4 = new MockLanguageModelV4({
      doStream: async () => ({
        stream: ReadableStream.from<LanguageModelV4StreamPart>([
          ...(model.doStreamCalls.length === 1
            ? [
                {
                  type: 'tool-call' as const,
                  toolCallId: 'first',
                  toolName: 'record',
                  input: '{"id":1}',
                },
                {
                  type: 'tool-call' as const,
                  toolCallId: 'slow',
                  toolName: 'slow',
                  input: '{}',
                },
                {
                  type: 'tool-call' as const,
                  toolCallId: 'second',
                  toolName: 'record',
                  input: '{"id":2}',
                },
              ]
            : [
                { type: 'text-start' as const, id: 'answer' },
                {
                  type: 'text-delta' as const,
                  id: 'answer',
                  delta: 'Recovered.',
                },
                { type: 'text-end' as const, id: 'answer' },
              ]),
          {
            type: 'finish',
            finishReason: {
              unified: model.doStreamCalls.length === 1 ? 'tool-calls' : 'stop',
              raw: undefined,
            },
            usage,
          },
        ]),
      }),
    });
    const root = defineAgent({
      ...declaration(model),
      toolCallConcurrency: 1,
      timeout: { tools: { slowMs: 20 } },
      tools: {
        record: defineTool({
          inputSchema: z.object({ id: z.number() }),
          execute: async ({ id }) => {
            maxActive = Math.max(maxActive, ++active);
            await setImmediate();
            active--;
            completed.push(id);
            return id;
          },
        }),
        slow: defineTool({
          inputSchema: z.object({}),
          execute: async (_, { abortSignal }) => {
            maxActive = Math.max(maxActive, ++active);
            try {
              await nextEvent(new EventEmitter(), 'never', {
                signal: abortSignal,
              });
            } finally {
              active--;
              slowAborted = abortSignal?.aborted ?? false;
            }
            return 'unexpected';
          },
        }),
      },
    });
    await using h = await harness(model, { declaration: root });
    await h.runtime.work();

    const result = await h.runtime.enqueue(
      { chatId: 'native-controls', userId: 'user' },
      turn('Run the tools.'),
    );
    const text = await collectText(result.stream);

    assert.equal(text, 'Recovered.');
    assert.deepEqual(completed, [1, 2]);
    assert.equal(maxActive, 1);
    assert.equal(slowAborted, true);
    assert.equal(model.doStreamCalls.length, 2);
    assert.equal(await h.streamStore.getStreamStatus(result.id), 'completed');
    assert.ok(
      (await h.streamStore.getChunks(result.id)).some(
        ({ data }) =>
          data.type === 'tool-output-error' && data.toolCallId === 'slow',
      ),
    );
  });

  void it.each([false, true], (tamper) =>
    it(`native approval policy ${tamper ? 'rejects a forged signature' : 'resumes signed approval after a host restart'}`, async () => {
      const { track, agent, model } = approvalSetup();
      const root = defineAgent({
        ...agent,
        reasoning: 'low',
        maxOutputTokens: 128,
        timeout: { totalMs: 5_000 },
        toolCallConcurrency: 1,
        experimental_toolApprovalSecret: 'integration-test-persistent-secret',
      });
      await using h = await harness(model, { declaration: root });
      await h.runtime.work();
      const conversation = {
        chatId: tamper ? 'signed-forged' : 'signed-resumed',
        userId: 'u1',
      };
      const ask = await h.runtime.enqueue(conversation, turn('send it'));
      await collectText(ask.stream);
      const { head, part } = await pausedToolCall(h.runtime, conversation);
      assert.equal(part.state, 'approval-requested');
      assert.notEqual(part.approval.signature ?? '', '');
      assert.equal(track.toolRuns, 0);
      await h.runtime[Symbol.asyncDispose]();
      await using resumed = await new AgentRuntime(root).initialize(
        defineStack(async () => ({
          storage: new ControlledAgentStorage({
            store: h.store,
            streams: h.streams,
            queue: h.queue,
            mailboxStore: h.mailboxStore,
          }),
          clock: globalThis,
        })),
      );
      await resumed.work();
      const message: UIMessage & { role: 'assistant' } = {
        ...head,
        role: 'assistant',
        parts: head.parts.map((candidate) =>
          isToolUIPart(candidate) && candidate.state === 'approval-requested'
            ? {
                ...candidate,
                state: 'approval-responded',
                approval: {
                  ...candidate.approval,
                  approved: true,
                  ...(tamper ? { signature: 'forged' } : {}),
                },
              }
            : candidate,
        ),
      };

      const continuation = await resumed.enqueue(conversation, {
        message,
        trigger: 'submit-message',
      });
      await Array.fromAsync(continuation.stream);

      assert.equal(
        (await resumed.observe(conversation).status(ask.id))?.status,
        tamper ? 'failed' : 'completed',
      );
      assert.equal(track.toolRuns, tamper ? 0 : 1);
      assert.equal(model.doStreamCalls.length, tamper ? 1 : 2);
      for (const request of model.doStreamCalls) {
        assert.equal(request.reasoning, 'low');
        assert.equal(request.maxOutputTokens, 128);
      }
    }),
  );

  it('continues once after AI SDK submits every sibling approval response', async (t) => {
    const { track, agent, model } = siblingApprovalSetup();
    await using h = await harness(model, { declaration: agent });
    await using _worker = await h.runtime.work();
    const conversation = { chatId: 'sibling-approvals', userId: 'u1' };
    const ask = await h.runtime.enqueue(conversation, turn('send both'));
    await collectText(ask.stream);

    await submitApprovalResponses(
      h.runtime,
      conversation,
      { toolCallId: 'first-email', approved: true },
      {
        toolCallId: 'second-email',
        approved: false,
        reason: 'skip the second',
      },
    );
    await waitForText(h.runtime, conversation, 'both approved', t.signal);
    assert.equal(track.toolRuns, 1, 'only the approved sibling executed');
    assert.equal(track.calls.length, 2, 'exactly one continuation was sampled');
  });

  it('persists the sibling decisions carried by the assistant message', async (t) => {
    const { track, agent, model } = siblingApprovalSetup();
    await using h = await harness(model, { declaration: agent });
    await using _worker = await h.runtime.work();
    const conversation = {
      chatId: 'concurrent-sibling-approvals',
      userId: 'u1',
    };
    const ask = await h.runtime.enqueue(conversation, turn('send both'));
    await collectText(ask.stream);

    await submitApprovalResponses(
      h.runtime,
      conversation,
      { toolCallId: 'first-email', approved: true },
      {
        toolCallId: 'second-email',
        approved: false,
        reason: 'skip the second',
      },
    );
    await waitFor(() => assert.equal(track.calls.length, 2), {
      interval: 25,
      signal: t.signal,
    });

    assert.equal(track.calls.length, 2, 'one continuation was sampled');
    assert.equal(track.toolRuns, 1, 'only the approved sibling executed');
    assert.equal(
      await waitForStatus(h.streamStore, ask.id, ['completed'], t.signal),
      'completed',
    );
    const final = (
      await h.runtime.observe(conversation).engine.getMessages()
    ).at(-1);
    assert.ok(final);
    assert.deepStrictEqual(
      final.parts.filter(isToolUIPart).map((part) => part.state),
      ['output-available', 'output-denied'],
    );
  });

  it('repairs parked-turn revival in the worker after the resumed turn settles', async (t) => {
    const { track, agent, model } = approvalSetup();
    await using h = await harness(model, {
      declaration: agent,
      queueFactory: (queue) => new FailOnceResumeParkedQueue(queue),
    });
    await using _worker = await h.runtime.work({ concurrency: 2 });
    const conversation = { chatId: 'approval-revival-retry', userId: 'u1' };
    const ask = await h.runtime.enqueue(conversation, turn('send it'));
    await collectText(ask.stream);
    const { part } = await pausedToolCall(h.runtime, conversation);
    const followup = await h.runtime.enqueue(
      conversation,
      turn('after approval'),
    );
    await waitFor(
      async () => {
        const jobs = await h.boss.findJobs(h.queue.queue, {
          key: conversation.chatId,
        });
        const parkedState = jobs.find(
          (job) =>
            queuedTurnSchema.safeParse(job.data).data?.streamId === followup.id,
        )?.state;
        assert.equal(parkedState, 'cancelled', 'the follow-up is parked first');
      },
      { interval: 25, signal: t.signal },
    );

    await submitApprovalResponses(h.runtime, conversation, {
      toolCallId: part.toolCallId,
      approved: true,
    });
    await waitFor(() => assert.equal(track.calls.length, 3), {
      interval: 25,
      signal: t.signal,
    });
    assert.equal(await h.streamStore.getStreamStatus(ask.id), 'completed');
    assert.deepStrictEqual(track.calls, [
      'send it',
      'send it',
      'after approval',
    ]);
  });

  it('continues an AI SDK denial without executing the tool', async (t) => {
    const { track, agent, model } = approvalSetup();
    await using h = await harness(model, { declaration: agent });
    await using _worker = await h.runtime.work();

    const conversation = { chatId: 'a3', userId: 'u1' };
    await collectText(
      (await h.runtime.enqueue(conversation, turn('send it'))).stream,
    );
    const { part } = await pausedToolCall(h.runtime, conversation);

    await submitApprovalResponses(h.runtime, conversation, {
      toolCallId: part.toolCallId,
      approved: false,
      reason: 'not today',
    });
    await waitForText(h.runtime, conversation, 'denied:send it', t.signal);
    assert.equal(track.toolRuns, 0, 'tool never executed');

    const final = (
      await h.runtime.observe(conversation).engine.getMessages()
    ).at(-1);
    assert.ok(final);
    const toolPart = final.parts.find(isToolUIPart);
    assert.ok(toolPart);
    assert.equal(toolPart.state, 'output-denied');
    assert.deepStrictEqual(
      {
        approved: toolPart.approval.approved,
        reason: toolPart.approval.reason,
      },
      { approved: false, reason: 'not today' },
    );
  });

  it('toolApproval gates the sandbox bash tool: the command runs only once approved, never when denied', async (t) => {
    const environment = new VirtualSandboxEnvironment();
    const calls: string[] = [];
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const text = lastUserText(prompt);
        calls.push(text);
        const chunks: LanguageModelV4StreamPart[] =
          calls.filter((call) => call === text).length === 1
            ? [
                {
                  type: 'tool-call',
                  toolCallId: `bash-${text}`,
                  toolName: 'bash',
                  input: JSON.stringify({
                    command: `echo ran > /${text}.txt`,
                    reasoning: 'record the run',
                  }),
                },
                {
                  type: 'finish',
                  finishReason: { unified: 'tool-calls', raw: '' },
                  usage,
                },
              ]
            : [
                { type: 'text-start', id: 't1' },
                { type: 'text-delta', id: 't1', delta: `continued:${text}` },
                { type: 'text-end', id: 't1' },
                {
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: '' },
                  usage,
                },
              ];
        return { stream: simulateReadableStream({ chunks }) };
      },
    });
    await using h = await harness(model, {
      declaration: {
        ...declaration(model),
        sandbox: {
          environment,
          open: async (chat) =>
            createBashTool({ sandbox: await environment.open(chat) }),
        },
        toolApproval: { bash: 'user-approval' },
      },
    });
    await using _worker = await h.runtime.work();
    const approvedChat = { chatId: 'bash-approved', userId: 'u1' };
    const deniedChat = { chatId: 'bash-denied', userId: 'u1' };
    const fileIn = async (chat: SandboxContext, path: string) => {
      await using sandbox = await environment.open(chat);
      return await sandbox.readTextFile({ path });
    };

    await collectText(
      (await h.runtime.enqueue(approvedChat, turn('approve'))).stream,
    );
    await collectText(
      (await h.runtime.enqueue(deniedChat, turn('deny'))).stream,
    );
    const approvedPause = await pausedToolCall(h.runtime, approvedChat);
    const deniedPause = await pausedToolCall(h.runtime, deniedChat);
    assert.deepStrictEqual(
      [
        [approvedPause.part.type, approvedPause.part.state],
        [deniedPause.part.type, deniedPause.part.state],
      ],
      [
        ['tool-bash', 'approval-requested'],
        ['tool-bash', 'approval-requested'],
      ],
    );
    assert.deepStrictEqual(
      await Promise.all(
        [approvedChat, deniedChat].flatMap((chat) => [
          fileIn(chat, '/approve.txt'),
          fileIn(chat, '/deny.txt'),
        ]),
      ),
      [null, null, null, null],
      'paused, not run',
    );

    await submitApprovalResponses(h.runtime, approvedChat, {
      toolCallId: approvedPause.part.toolCallId,
      approved: true,
    });
    await submitApprovalResponses(h.runtime, deniedChat, {
      toolCallId: deniedPause.part.toolCallId,
      approved: false,
      reason: 'no',
    });
    await waitForText(h.runtime, approvedChat, 'continued:approve', t.signal);
    await waitForText(h.runtime, deniedChat, 'continued:deny', t.signal);

    assert.deepStrictEqual(
      await Promise.all(
        [approvedChat, deniedChat].flatMap((chat) => [
          fileIn(chat, '/approve.txt'),
          fileIn(chat, '/deny.txt'),
        ]),
      ),
      ['ran\n', null, null, null],
      'approved ran once in its chat; denied never ran',
    );
    const [approvedFinal, deniedFinal] = await Promise.all(
      [approvedChat, deniedChat].map(
        async (chat) =>
          (await h.runtime.observe(chat).engine.getMessages())
            .at(-1)
            ?.parts.find(isToolUIPart)?.state,
      ),
    );
    assert.deepStrictEqual(
      [approvedFinal, deniedFinal],
      ['output-available', 'output-denied'],
    );
  });

  it('turns enqueued while a chat awaits approval queue behind it, in order', async (t) => {
    const { track, agent, model } = approvalSetup();
    await using h = await harness(model, { declaration: agent });
    await using _worker = await h.runtime.work({ concurrency: 2 });

    const conversation = { chatId: 'a4', userId: 'u1' };
    await collectText(
      (await h.runtime.enqueue(conversation, turn('send it'))).stream,
    );
    const { part } = await pausedToolCall(h.runtime, conversation);

    const second = await h.runtime.enqueue(conversation, turn('two'));
    const third = await h.runtime.enqueue(conversation, turn('three'));
    await waitFor(
      async () => {
        const jobs = await h.boss.findJobs(h.queue.queue, { key: 'a4' });
        assert.equal(jobs.filter((j) => j.state === 'cancelled').length, 2);
      },
      { interval: 20, signal: t.signal },
    );
    assert.deepStrictEqual(
      track.calls,
      ['send it'],
      'gated turns parked — model untouched while approval pends',
    );

    await submitApprovalResponses(h.runtime, conversation, {
      toolCallId: part.toolCallId,
      approved: true,
    });
    const [, b, c] = await Promise.all([
      waitForText(h.runtime, conversation, 'done:send it', t.signal),
      collectText(second.stream),
      collectText(third.stream),
    ]);
    assert.equal(b, 'reply:two');
    assert.equal(c, 'reply:three');
    assert.deepStrictEqual(
      track.calls,
      ['send it', 'send it', 'two', 'three'],
      'continuation first, then parked turns in original order',
    );
  });

  it('an AI SDK approval continuation leaves no queue job behind', async (t) => {
    const { agent, model } = approvalSetup();
    await using h = await harness(model, { declaration: agent });
    await using _worker = await h.runtime.work();

    const conversation = { chatId: 'gc-pause', userId: 'u1' };
    await collectText(
      (await h.runtime.enqueue(conversation, turn('send it'))).stream,
    );
    const { part } = await pausedToolCall(h.runtime, conversation);

    const whilePaused = await h.boss.findJobs(h.queue.queue, {
      key: 'gc-pause',
    });
    assert.deepStrictEqual(
      whilePaused.map((j) => j.state),
      [],
      'the paused turn committed to the chain, so its job is gone — the pause lives only in the chain',
    );

    await submitApprovalResponses(h.runtime, conversation, {
      toolCallId: part.toolCallId,
      approved: true,
    });
    await waitForText(h.runtime, conversation, 'done:send it', t.signal);

    await waitFor(
      async () => {
        const afterApprove = await h.boss.findJobs(h.queue.queue, {
          key: 'gc-pause',
        });
        assert.deepStrictEqual(
          afterApprove.map((j) => j.state),
          [],
          'the assistant-message continuation is deleted once it commits',
        );
      },
      { interval: 20, signal: t.signal },
    );
  });

  it('the deny flow leaves no queue job behind', async (t) => {
    const { track, agent, model } = approvalSetup();
    await using h = await harness(model, { declaration: agent });
    await using _worker = await h.runtime.work();

    const conversation = { chatId: 'gc-deny', userId: 'u1' };
    await collectText(
      (await h.runtime.enqueue(conversation, turn('send it'))).stream,
    );
    const { part } = await pausedToolCall(h.runtime, conversation);

    await submitApprovalResponses(h.runtime, conversation, {
      toolCallId: part.toolCallId,
      approved: false,
      reason: 'nope',
    });
    await waitForText(h.runtime, conversation, 'denied:send it', t.signal);
    assert.equal(track.toolRuns, 0, 'tool never ran');

    await waitFor(
      async () => {
        const jobs = await h.boss.findJobs(h.queue.queue, { key: 'gc-deny' });
        assert.deepStrictEqual(
          jobs.map((j) => j.state),
          [],
          'denied continuation commits and its job is deleted',
        );
      },
      { interval: 20, signal: t.signal },
    );
  });

  it('fails a queued turn whose job pg-boss retention deleted, so its watch() stream ends with an error once a worker starts', async (t) => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(scriptedModel(track));
    await h.boss.updateQueue(h.queue.queue, { retentionSeconds: 1 });

    const queued = await h.runtime.enqueue(
      { chatId: 'retained-turn', userId: 'u1' },
      turn('lost me'),
    );
    await waitFor(
      async () => {
        await h.boss.supervise(h.queue.queue);
        assert.deepStrictEqual(
          await h.boss.findJobs(h.queue.queue, {
            data: { streamId: queued.id },
          }),
          [],
        );
      },
      { interval: 100, signal: t.signal },
    );

    await using _worker = await h.runtime.work();

    assert.deepStrictEqual(
      await untilAborted(Array.fromAsync(queued.stream), t.signal),
      [{ type: 'error', errorText: LOST_TURN_ERROR }],
    );
    assert.deepStrictEqual(track.calls, [], 'the lost turn never ran');
  });

  it("keeps a parked follow-up queued through a worker restart past the queue's retention, then runs it when its approval resolves", async (t) => {
    const { track, agent, model } = approvalSetup();
    await using h = await harness(model, { declaration: agent });
    const conversation = { chatId: 'parked-restart', userId: 'u1' };
    const followUp = await (async () => {
      await using _worker = await h.runtime.work();
      await collectText(
        (await h.runtime.enqueue(conversation, turn('send it'))).stream,
      );
      const queued = await h.runtime.enqueue(conversation, turn('two'));
      await waitFor(
        async () =>
          assert.deepStrictEqual(
            (
              await h.boss.findJobs(h.queue.queue, {
                data: { streamId: queued.id },
              })
            ).map((job) => job.state),
            ['cancelled'],
          ),
        { interval: 20, signal: t.signal },
      );
      return queued;
    })();
    await h.boss.updateQueue(h.queue.queue, { retentionSeconds: 1 });
    await waitFor(
      async () => {
        const parked = (
          await h.boss.findJobs(h.queue.queue, {
            data: { streamId: followUp.id },
          })
        ).at(0);
        assert.ok(parked, 'the parked job exists');
        assert.ok(
          parked.createdOn.getTime() < Date.now() - 1_000,
          "the parked job is older than the queue's retention",
        );
      },
      { signal: t.signal },
    );

    await using _worker = await h.runtime.work();
    assert.equal(
      await h.streamStore.getStreamStatus(followUp.id),
      'queued',
      'the parked follow-up is not lost',
    );
    const { part } = await pausedToolCall(h.runtime, conversation);
    await submitApprovalResponses(h.runtime, conversation, {
      toolCallId: part.toolCallId,
      approved: true,
    });

    assert.equal(
      await untilAborted(collectText(followUp.stream), t.signal),
      'reply:two',
    );
    assert.deepStrictEqual(track.calls, ['send it', 'send it', 'two']);
  });

  it('fails an approval continuation whose job was lost, so observe().resume() ends with an error', async (t) => {
    const { track, agent, model } = approvalSetup();
    await using h = await harness(model, { declaration: agent });
    const conversation = { chatId: 'lost-continuation', userId: 'u1' };
    await (async () => {
      await using _worker = await h.runtime.work();
      await collectText(
        (await h.runtime.enqueue(conversation, turn('send it'))).stream,
      );
    })();
    await h.boss.updateQueue(h.queue.queue, { retentionSeconds: 1 });
    const { part } = await pausedToolCall(h.runtime, conversation);
    const continuation = await submitApprovalResponses(
      h.runtime,
      conversation,
      { toolCallId: part.toolCallId, approved: true },
    );
    await waitFor(
      async () => {
        await h.boss.supervise(h.queue.queue);
        assert.deepStrictEqual(
          await h.boss.findJobs(h.queue.queue, {
            data: { streamId: continuation.id },
          }),
          [],
        );
      },
      { interval: 100, signal: t.signal },
    );

    await using _worker = await h.runtime.work();

    const resumed = await h.runtime.observe(conversation).resume();
    assert.ok(resumed);
    assert.deepStrictEqual(
      await untilAborted(Array.fromAsync(resumed), t.signal),
      [{ type: 'error', errorText: LOST_TURN_ERROR }],
    );
    assert.equal(track.toolRuns, 0, 'the lost continuation never ran');
  });

  it('parked follow-ups survive a maintenance pass while gated, then revive in order and leave no jobs behind', async (t) => {
    const { track, agent, model } = approvalSetup();
    await using h = await harness(model, { declaration: agent });
    await using _worker = await h.runtime.work({ concurrency: 2 });

    const conversation = { chatId: 'gc-behind', userId: 'u1' };
    await collectText(
      (await h.runtime.enqueue(conversation, turn('send it'))).stream,
    );
    const { part } = await pausedToolCall(h.runtime, conversation);

    const second = await h.runtime.enqueue(conversation, turn('two'));
    const third = await h.runtime.enqueue(conversation, turn('three'));
    const fourth = await h.runtime.enqueue(conversation, turn('four'));
    await waitFor(
      async () => {
        const parked = await h.boss.findJobs(h.queue.queue, {
          key: 'gc-behind',
        });
        assert.equal(
          parked.filter((j) => j.state === 'cancelled').length,
          3,
          'all three follow-ups are parked (cancelled)',
        );
      },
      { interval: 20, signal: t.signal },
    );
    assert.deepStrictEqual(
      track.calls,
      ['send it'],
      'gated — parked turns did not run',
    );

    // The maintenance pass that would delete a retention-eligible job.
    await h.boss.supervise(h.queue.queue);
    const survived = await h.boss.findJobs(h.queue.queue, { key: 'gc-behind' });
    assert.equal(
      survived.filter((j) => j.state === 'cancelled').length,
      3,
      'parked follow-ups survive maintenance — no retention deadline',
    );

    await submitApprovalResponses(h.runtime, conversation, {
      toolCallId: part.toolCallId,
      approved: true,
    });
    const [, b, c, d] = await Promise.all([
      waitForText(h.runtime, conversation, 'done:send it', t.signal),
      collectText(second.stream),
      collectText(third.stream),
      collectText(fourth.stream),
    ]);
    assert.equal(b, 'reply:two');
    assert.equal(c, 'reply:three');
    assert.equal(d, 'reply:four');
    assert.deepStrictEqual(
      track.calls,
      ['send it', 'send it', 'two', 'three', 'four'],
      'continuation first, then the three revived follow-ups in original order',
    );

    await waitFor(
      async () => {
        const leftover = await h.boss.findJobs(h.queue.queue, {
          key: 'gc-behind',
        });
        assert.deepStrictEqual(
          leftover.map((j) => j.state),
          [],
          'every job is deleted once its turn commits — nothing accumulates',
        );
      },
      { interval: 20, signal: t.signal },
    );
  });

  it('a turn cancelled while queued leaves no job behind when the worker skips it', async (t) => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(scriptedModel(track));

    const conversation = { chatId: 'gc-cancelq', userId: 'u1' };
    const { id, stream } = await h.runtime.enqueue(conversation, turn('never'));
    await h.runtime.observe(conversation).cancel(id);

    await using _worker = await h.runtime.work();

    await collectText(stream);

    await waitFor(
      async () => {
        const jobs = await h.boss.findJobs(h.queue.queue, {
          key: 'gc-cancelq',
        });
        assert.deepStrictEqual(
          jobs.map((j) => j.state),
          [],
          'the skipped job is deleted, not left dangling in the queue',
        );
      },
      { interval: 20, signal: t.signal },
    );
    assert.deepStrictEqual(track.calls, [], 'the cancelled turn never ran');
  });

  it('resumeParked revives a user-cancelled follow-up, but the terminal-stream check skips it and cleans it up', async (t) => {
    const { track, agent, model } = approvalSetup();
    await using h = await harness(model, { declaration: agent });
    await using _worker = await h.runtime.work({ concurrency: 2 });

    const conversation = { chatId: 'gc-parkcancel', userId: 'u1' };
    await collectText(
      (await h.runtime.enqueue(conversation, turn('send it'))).stream,
    );
    const { part } = await pausedToolCall(h.runtime, conversation);

    // A follow-up arrives while gated and parks (job cancelled, stream queued).
    const second = await h.runtime.enqueue(conversation, turn('two'));
    await waitForStatus(h.streamStore, second.id, ['queued'], t.signal);
    await waitFor(
      async () => {
        const parked = await h.boss.findJobs(h.queue.queue, {
          key: 'gc-parkcancel',
        });
        assert.equal(
          parked.filter((j) => j.state === 'cancelled').length,
          1,
          'the follow-up is parked',
        );
      },
      { interval: 20, signal: t.signal },
    );

    // The user cancels that follow-up (stream → cancelled) while it is parked.
    await h.runtime.observe(conversation).cancel(second.id);
    assert.equal(await h.streamStore.getStreamStatus(second.id), 'cancelled');

    // Approving revives every cancelled job for the chat — including the
    // user-cancelled follow-up — but executeTurn's terminal-stream check skips
    // it, so it never reaches the model and its job is cleaned up.
    await submitApprovalResponses(h.runtime, conversation, {
      toolCallId: part.toolCallId,
      approved: true,
    });
    await waitForText(h.runtime, conversation, 'done:send it', t.signal);

    await waitFor(
      async () => {
        const leftover = await h.boss.findJobs(h.queue.queue, {
          key: 'gc-parkcancel',
        });
        assert.deepStrictEqual(
          leftover.map((j) => j.state),
          [],
          'the skipped follow-up job is deleted, not left dangling',
        );
      },
      { interval: 20, signal: t.signal },
    );
    assert.deepStrictEqual(
      track.calls,
      ['send it', 'send it'],
      'the user-cancelled follow-up never ran — only the pause and its continuation',
    );
  });

  it('cancelling a paused turn is currently a no-op: the pause survives and is still approvable', async (t) => {
    const { track, agent, model } = approvalSetup();
    await using h = await harness(model, { declaration: agent });
    await using _worker = await h.runtime.work();

    const conversation = { chatId: 'gc-cancelpaused', userId: 'u1' };
    const paused = await h.runtime.enqueue(conversation, turn('send it'));
    await collectText(paused.stream);
    const { part } = await pausedToolCall(h.runtime, conversation);

    // The paused turn's stream is terminal (completed), so cancel() no-ops.
    // (DESIGN/TODO flag this edge as undecided — pinning the CURRENT behavior so
    // a future "cancel-of-paused = deny" change is a visible, deliberate break.)
    await h.runtime.observe(conversation).cancel();
    assert.equal(await h.streamStore.getStreamStatus(paused.id), 'completed');
    const stillPaused = await pausedToolCall(h.runtime, conversation);
    assert.equal(
      stillPaused.part.state,
      'approval-requested',
      'pause survived the cancel',
    );

    await submitApprovalResponses(h.runtime, conversation, {
      toolCallId: part.toolCallId,
      approved: true,
    });
    await waitForText(h.runtime, conversation, 'done:send it', t.signal);
    assert.equal(track.toolRuns, 1, 'still approvable after the no-op cancel');
  });

  it('a crashed turn is marked failed and unblocks the next turn in the chat', async (t) => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(scriptedModel(track));
    await using _worker = await h.runtime.work();

    const conversation = { chatId: 'c8', userId: 'u1' };
    const crashed = await h.runtime.enqueue(conversation, turn('boom'));
    const next = await h.runtime.enqueue(conversation, turn('after'));

    await waitForStatus(h.streamStore, crashed.id, ['failed'], t.signal);
    const text = await collectText(next.stream);
    assert.equal(text, 'reply:after', 'chat unblocked after the failure');
    assert.equal(await h.streamStore.getStreamStatus(crashed.id), 'failed');
  });
});

describe('zukhruf runtime — conversation status', () => {
  const idle: ConversationStatus = { type: 'idle' };
  const systemError: ConversationStatus = { type: 'systemError' };
  const active = (
    ...activeFlags: ConversationActiveFlag[]
  ): ConversationStatus => ({ type: 'active', activeFlags });

  function recordStatuses(
    runtime: AgentHost,
    conversation: { chatId: string; userId: string },
    signal: AbortSignal,
  ) {
    const seen: ConversationStatus[] = [];
    const done = (async () => {
      try {
        for await (const change of await runtime.subscribeConversationStatus(
          signal,
        )) {
          if (change.type !== 'change') continue;
          if (change.conversation.chatId === conversation.chatId) {
            seen.push(change.status);
          }
        }
      } catch (error) {
        if (!(Error.isError(error) && error.name === 'AbortError')) {
          throw error;
        }
      }
    })();
    return { seen, done };
  }

  it('publishes active then idle for one turn and agrees with the pull view', async (t) => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(scriptedModel(track));
    await using _worker = await h.runtime.work();
    const conversation = { chatId: 'status-turn', userId: 'u1' };
    const abort = new AbortController();
    const { seen, done } = recordStatuses(
      h.runtime,
      conversation,
      abort.signal,
    );
    try {
      const { stream } = await h.runtime.enqueue(conversation, turn('hi'));
      assert.equal(await collectText(stream), 'reply:hi');
      await waitFor(() => assert.deepStrictEqual(seen.at(-1), idle), {
        interval: 25,
        signal: t.signal,
      });

      assert.deepStrictEqual(seen, [active(), idle]);
      assert.deepStrictEqual(
        await h.runtime.observe(conversation).conversationStatus(),
        idle,
      );
      assert.deepStrictEqual(
        (await h.runtime.listHistory(conversation.userId)).find(
          ({ chatId }) => chatId === conversation.chatId,
        )?.status,
        idle,
      );
    } finally {
      abort.abort();
      await done;
    }
  });

  it('reports systemError after a failed turn and clears it on the next successful turn', async (t) => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(scriptedModel(track));
    await using _worker = await h.runtime.work();
    const conversation = { chatId: 'status-failure', userId: 'u1' };
    const abort = new AbortController();
    const { seen, done } = recordStatuses(
      h.runtime,
      conversation,
      abort.signal,
    );
    try {
      const crashed = await h.runtime.enqueue(conversation, turn('boom'));
      await waitForStatus(h.streamStore, crashed.id, ['failed'], t.signal);
      await waitFor(() => assert.deepStrictEqual(seen.at(-1), systemError), {
        interval: 25,
        signal: t.signal,
      });
      assert.deepStrictEqual(seen, [active(), systemError]);
      assert.deepStrictEqual(
        await h.runtime.observe(conversation).conversationStatus(),
        systemError,
      );

      const next = await h.runtime.enqueue(conversation, turn('after'));
      assert.equal(await collectText(next.stream), 'reply:after');
      await waitFor(() => assert.deepStrictEqual(seen.at(-1), idle), {
        interval: 25,
        signal: t.signal,
      });

      assert.deepStrictEqual(seen, [active(), systemError, active(), idle]);
    } finally {
      abort.abort();
      await done;
    }
  });

  it('reports waitingOnApproval while paused, keeps it across a parked ask, and clears it after the continuation', async (t) => {
    const { track, agent, model } = approvalSetup();
    await using h = await harness(model, { declaration: agent });
    await using _worker = await h.runtime.work();
    const conversation = { chatId: 'status-approval', userId: 'u1' };
    const abort = new AbortController();
    const { seen, done } = recordStatuses(
      h.runtime,
      conversation,
      abort.signal,
    );
    try {
      const paused = await h.runtime.enqueue(conversation, turn('send it'));
      assert.equal(await collectText(paused.stream), 'working ');
      await waitFor(
        () => assert.deepStrictEqual(seen.at(-1), active('waitingOnApproval')),
        { interval: 25, signal: t.signal },
      );
      assert.deepStrictEqual(seen, [active(), active('waitingOnApproval')]);
      const { part } = await pausedToolCall(h.runtime, conversation);

      await h.runtime.enqueue(conversation, turn('while paused'));
      await waitFor(
        async () =>
          assert.equal(await h.queue.getTurnActivity(conversation), 'idle'),
        { interval: 25, signal: t.signal },
      );
      assert.deepStrictEqual(
        seen,
        [active(), active('waitingOnApproval')],
        'a parked ask does not change the paused status',
      );
      assert.deepStrictEqual(
        await h.runtime.observe(conversation).conversationStatus(),
        active('waitingOnApproval'),
      );
      assert.deepStrictEqual(
        (await h.runtime.listHistory(conversation.userId)).find(
          ({ chatId }) => chatId === conversation.chatId,
        )?.status,
        active('waitingOnApproval'),
      );

      await submitApprovalResponses(h.runtime, conversation, {
        toolCallId: part.toolCallId,
        approved: true,
      });
      await waitForText(h.runtime, conversation, 'done:send it', t.signal);
      await waitForText(
        h.runtime,
        conversation,
        'reply:while paused',
        t.signal,
      );
      await waitFor(() => assert.deepStrictEqual(seen.at(-1), idle), {
        interval: 25,
        signal: t.signal,
      });

      assert.deepStrictEqual(seen, [
        active(),
        active('waitingOnApproval'),
        active(),
        idle,
      ]);
      assert.equal(track.toolRuns, 1);
    } finally {
      abort.abort();
      await done;
    }
  });

  it('reports waitingOnUserInput while a client tool awaits its output', async (t) => {
    const { clientTools, model, track } = clientToolSetup();
    await using h = await harness(model);
    await using _worker = await h.runtime.work();
    const conversation = { chatId: 'status-client-tool', userId: 'u1' };
    const abort = new AbortController();
    const { seen, done } = recordStatuses(
      h.runtime,
      conversation,
      abort.signal,
    );
    try {
      const ask = await h.runtime.enqueue(conversation, {
        ...turn('Help me prioritize'),
        tools: clientTools,
      });
      assert.equal(await collectText(ask.stream), '');
      await waitFor(
        () => assert.deepStrictEqual(seen.at(-1), active('waitingOnUserInput')),
        { interval: 25, signal: t.signal },
      );
      assert.deepStrictEqual(seen, [active(), active('waitingOnUserInput')]);
      const { head, part } = await pausedToolCall(h.runtime, conversation);

      const message: UIMessage & { role: 'assistant' } = {
        ...head,
        role: 'assistant',
        parts: head.parts.map((candidate) =>
          isToolUIPart(candidate) &&
          candidate.state === 'input-available' &&
          candidate.toolCallId === part.toolCallId
            ? {
                ...candidate,
                state: 'output-available' as const,
                output: {
                  answers: [
                    {
                      type: 'choice',
                      question: 'What should I prioritize?',
                      multiSelect: false,
                      choice: { label: 'Deep work', value: 'deep-work' },
                    },
                  ],
                },
              }
            : candidate,
        ),
      };
      await h.runtime.enqueue(conversation, {
        message,
        tools: clientTools,
        trigger: 'submit-message',
      });
      await waitForText(
        h.runtime,
        conversation,
        'Prioritize deep work.',
        t.signal,
      );
      await waitFor(() => assert.deepStrictEqual(seen.at(-1), idle), {
        interval: 25,
        signal: t.signal,
      });

      assert.deepStrictEqual(seen, [
        active(),
        active('waitingOnUserInput'),
        active(),
        idle,
      ]);
      assert.equal(track.calls, 2);
    } finally {
      abort.abort();
      await done;
    }
  });

  it('reports waitingOnApproval again after its queued continuation is cancelled', async (t) => {
    const { track, agent, model } = approvalSetup();
    await using h = await harness(model, { declaration: agent });
    const conversation = {
      chatId: 'status-cancelled-continuation',
      userId: 'u1',
    };
    const abort = new AbortController();
    const { seen, done } = recordStatuses(
      h.runtime,
      conversation,
      abort.signal,
    );
    try {
      const pausing = await h.runtime.work();
      const paused = await h.runtime.enqueue(conversation, turn('send it'));
      assert.equal(await collectText(paused.stream), 'working ');
      await pausing[Symbol.asyncDispose]();
      const { part } = await pausedToolCall(h.runtime, conversation);

      await submitApprovalResponses(h.runtime, conversation, {
        toolCallId: part.toolCallId,
        approved: true,
      });
      assert.deepStrictEqual(
        await h.runtime.observe(conversation).conversationStatus(),
        active(),
        'the queued continuation carries the answer',
      );
      await h.runtime.observe(conversation).cancel();
      assert.equal(await h.streamStore.getStreamStatus(paused.id), 'cancelled');

      assert.deepStrictEqual(
        await h.runtime.observe(conversation).conversationStatus(),
        active('waitingOnApproval'),
      );
      assert.deepStrictEqual(
        (await h.runtime.listHistory(conversation.userId)).find(
          ({ chatId }) => chatId === conversation.chatId,
        )?.status,
        active('waitingOnApproval'),
      );
      await waitFor(
        () => assert.deepStrictEqual(seen.at(-1), active('waitingOnApproval')),
        { interval: 25, signal: t.signal },
      );
      assert.deepStrictEqual(seen, [
        active(),
        active('waitingOnApproval'),
        active(),
        active('waitingOnApproval'),
      ]);

      await using _worker = await h.runtime.work();
      await submitApprovalResponses(h.runtime, conversation, {
        toolCallId: part.toolCallId,
        approved: true,
      });
      await waitForText(h.runtime, conversation, 'done:send it', t.signal);
      await waitFor(() => assert.deepStrictEqual(seen.at(-1), idle), {
        interval: 25,
        signal: t.signal,
      });
      assert.equal(track.toolRuns, 1);
    } finally {
      abort.abort();
      await done;
    }
  });

  function capturePluginHost() {
    const hosts: AgentPluginHost[] = [];
    const definition: AgentPluginDefinition = {
      name: 'host-capture',
      create: () => ({
        initialize: async (host) => {
          hosts.push(host);
        },
      }),
    };
    return {
      definition,
      host: () => {
        const host = hosts.at(0);
        assert.ok(host, 'the plugin was initialized');
        return host;
      },
    };
  }

  it('plugins see a conversation as unavailable while an approval is unanswered, including after a cancelled continuation', async (t) => {
    const { agent, model } = approvalSetup();
    const capture = capturePluginHost();
    await using h = await harness(model, {
      declaration: agent,
      composition: () => ({ definitions: [capture.definition] }),
    });
    const host = capture.host();
    const conversation = { chatId: 'availability-approval', userId: 'u1' };
    const observed = async () => ({
      available: await host.isConversationAvailable(conversation),
      status: await h.runtime.observe(conversation).conversationStatus(),
    });

    const pausing = await h.runtime.work();
    const paused = await h.runtime.enqueue(conversation, turn('send it'));
    await collectText(paused.stream);
    await pausing[Symbol.asyncDispose]();
    assert.deepStrictEqual(await observed(), {
      available: false,
      status: active('waitingOnApproval'),
    });

    const { part } = await pausedToolCall(h.runtime, conversation);
    await submitApprovalResponses(h.runtime, conversation, {
      toolCallId: part.toolCallId,
      approved: true,
    });
    assert.deepStrictEqual(await observed(), {
      available: false,
      status: active(),
    });

    await h.runtime.observe(conversation).cancel();
    assert.deepStrictEqual(await observed(), {
      available: false,
      status: active('waitingOnApproval'),
    });

    await using _worker = await h.runtime.work();
    await submitApprovalResponses(h.runtime, conversation, {
      toolCallId: part.toolCallId,
      approved: true,
    });
    await waitForText(h.runtime, conversation, 'done:send it', t.signal);
    await waitFor(
      async () =>
        assert.deepStrictEqual(await observed(), {
          available: true,
          status: idle,
        }),
      { interval: 25, signal: t.signal },
    );
  });

  it('plugins see a conversation whose latest turn failed as available', async (t) => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    const capture = capturePluginHost();
    await using h = await harness(scriptedModel(track), {
      composition: () => ({ definitions: [capture.definition] }),
    });
    await using _worker = await h.runtime.work();
    const conversation = { chatId: 'availability-failed', userId: 'u1' };

    const crashed = await h.runtime.enqueue(conversation, turn('boom'));
    await waitForStatus(h.streamStore, crashed.id, ['failed'], t.signal);

    await waitFor(
      async () =>
        assert.deepStrictEqual(
          {
            available: await capture
              .host()
              .isConversationAvailable(conversation),
            status: await h.runtime.observe(conversation).conversationStatus(),
          },
          { available: true, status: systemError },
        ),
      { interval: 25, signal: t.signal },
    );
  });

  it('returns to idle after the running turn is cancelled', async (t) => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(slowModel(track));
    await using _worker = await h.runtime.work();
    const conversation = { chatId: 'status-cancel', userId: 'u1' };
    const abort = new AbortController();
    const { seen, done } = recordStatuses(
      h.runtime,
      conversation,
      abort.signal,
    );
    try {
      const { id } = await h.runtime.enqueue(conversation, turn('go'));
      await waitForStatus(h.streamStore, id, ['running'], t.signal);
      await waitFor(() => assert.deepStrictEqual(seen.at(-1), active()), {
        interval: 25,
        signal: t.signal,
      });

      await h.runtime.observe(conversation).cancel(id);
      await waitForStatus(h.streamStore, id, ['cancelled'], t.signal);
      await waitFor(() => assert.deepStrictEqual(seen.at(-1), idle), {
        interval: 25,
        signal: t.signal,
      });

      assert.deepStrictEqual(seen, [active(), idle]);
    } finally {
      abort.abort();
      await done;
    }
  });

  it('reports systemError when turn setup fails before the model runs', async (t) => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    const model = scriptedModel(track);
    const agentDeclaration = declaration(model);
    agentDeclaration.sandbox = {
      environment: new VirtualSandboxEnvironment(),
      open: async () => {
        throw new Error('sandbox setup failed');
      },
    };
    await using h = await harness(model, {
      declaration: agentDeclaration,
    });
    await using _worker = await h.runtime.work();
    const conversation = { chatId: 'status-setup-failure', userId: 'u1' };
    const abort = new AbortController();
    const { seen, done } = recordStatuses(
      h.runtime,
      conversation,
      abort.signal,
    );
    try {
      const failed = await h.runtime.enqueue(conversation, turn('first'));
      await waitForStatus(h.streamStore, failed.id, ['failed'], t.signal);
      await waitFor(() => assert.deepStrictEqual(seen.at(-1), systemError), {
        interval: 25,
        signal: t.signal,
      });

      assert.deepStrictEqual(seen, [active(), systemError]);
      assert.deepStrictEqual(
        await h.runtime.observe(conversation).conversationStatus(),
        systemError,
      );
      assert.deepEqual(track.calls, []);
    } finally {
      abort.abort();
      await done;
    }
  });
});

describe('zukhruf runtime — session read', () => {
  it('lists a mailbox wake whose model call fails before any output as a failed turn with no messages', async (t) => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(scriptedModel(track));
    await using _worker = await h.runtime.work();
    const conversation = { chatId: 'read-failed-wake', userId: 'u1' };

    await h.runtime.deliver(
      createInterAgentCommunication({
        author: { chatId: 'read-failed-wake-peer', userId: 'u1' },
        recipient: conversation,
        content: 'boom',
      }),
      MessageDeliveryModes.TriggerTurn,
    );
    await waitFor(
      async () =>
        assert.deepStrictEqual(
          await h.runtime.observe(conversation).conversationStatus(),
          { type: 'systemError' },
        ),
      { interval: 25, signal: t.signal },
    );

    const [turnId] = await h.streamStore.listStreamIds({ status: 'failed' });
    assert.deepStrictEqual(await h.runtime.observe(conversation).read(), {
      messages: [],
      turns: [
        {
          turnId,
          status: 'failed',
          messageIds: [],
          error: 'An error occurred.',
        },
      ],
      status: { type: 'systemError' },
    });
  });

  it('creates no chat for a conversation that has none', async () => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    await using h = await harness(scriptedModel(track));
    const conversation = { chatId: 'read-unknown', userId: 'u1' };

    assert.deepStrictEqual(await h.runtime.observe(conversation).read(), {
      messages: [],
      turns: [],
      status: { type: 'idle' },
    });
    assert.equal(await h.store.getChat(conversation.chatId), undefined);
  });
});

describe('zukhruf runtime — cross-process conversation status', () => {
  it('rejects a status subscription with the error of a change source that fails to subscribe, and the next subscription subscribes the source again', async () => {
    const refused = new Error('change source refused');
    let subscribes = 0;
    await using h = await harness(new MockLanguageModelV4(), {
      runtime: ({ boss }) => {
        const source = new PgBossConversationStatusChangeSource(boss);
        return {
          conversationStatusChanges: {
            notify: (conversation) => source.notify(conversation),
            subscribe: async (signal) => {
              subscribes += 1;
              if (subscribes === 1) throw refused;
              return source.subscribe(signal);
            },
          },
        };
      },
    });

    await assert.rejects(
      h.runtime.subscribeConversationStatus(new AbortController().signal),
      (error) => error === refused,
    );

    const abort = new AbortController();
    const subscription = await h.runtime.subscribeConversationStatus(
      abort.signal,
    );
    abort.abort();
    await assert.rejects(Array.fromAsync(subscription), {
      name: 'AbortError',
    });
    assert.equal(subscribes, 2);
  });

  it('awaits the database listener cleanup when the last subscriber exits', async () => {
    const closing: PromiseWithResolvers<void> = Promise.withResolvers();
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const closed: PromiseWithResolvers<void> = Promise.withResolvers();
    await using h = await harness(new MockLanguageModelV4(), {
      runtime: ({ boss }) => {
        const db = boss.getDb();
        const listen = db.listen?.bind(db);
        assert.ok(listen, 'the database supports LISTEN');
        db.listen = async (...args) => {
          const handle = await listen(...args);
          return {
            async close() {
              closing.resolve();
              await release.promise;
              await handle.close();
              closed.resolve();
            },
          };
        };
        return {
          conversationStatusChanges: new PgBossConversationStatusChangeSource(
            boss,
          ),
        };
      },
    });
    const abort = new AbortController();
    const subscription = await h.runtime.subscribeConversationStatus(
      abort.signal,
    );
    let finished = false;
    const consume = assert
      .rejects(Array.fromAsync(subscription), { name: 'AbortError' })
      .finally(() => {
        finished = true;
      });
    abort.abort();
    try {
      await closing.promise;
      await setImmediate();
      assert.equal(
        finished,
        false,
        'subscription must await UNLISTEN before its database can close',
      );
    } finally {
      release.resolve();
      await closed.promise;
      await consume;
    }
  });

  it('a runtime without a worker observes turns executed by another runtime over the shared database', async (t) => {
    const track: ModelTrack = { active: 0, maxActive: 0, calls: [] };
    const model = scriptedModel(track);
    await using h = await harness(model, {
      runtime: ({ boss }) => ({
        conversationStatusChanges: new PgBossConversationStatusChangeSource(
          boss,
        ),
      }),
    });
    const observerQueue = await PgBossTurnQueue.create(h.boss, {
      pollingIntervalSeconds: 0.5,
      schema: 'pgboss',
    });
    const observerSetup = new AgentRuntime(declaration(model));
    const observerStack = defineStack(async () => ({
      storage: new ControlledAgentStorage({
        store: h.store,
        streams: h.streams,
        queue: observerQueue,
        mailboxStore: h.mailboxStore,
      }),
      clock: globalThis,
      conversationStatusChanges: new PgBossConversationStatusChangeSource(
        h.boss,
      ),
    }));
    const observer = await observerSetup.initialize(observerStack);
    await using _worker = await h.runtime.work();
    const conversation = { chatId: 'cross-process-status', userId: 'u1' };
    const abort = new AbortController();
    const seen: ConversationStatus[] = [];
    const done = (async () => {
      try {
        for await (const change of await observer.subscribeConversationStatus(
          abort.signal,
        )) {
          if (change.type !== 'change') continue;
          if (change.conversation.chatId === conversation.chatId) {
            seen.push(change.status);
          }
        }
      } catch (error) {
        if (!(Error.isError(error) && error.name === 'AbortError')) {
          throw error;
        }
      }
    })();
    try {
      const { stream } = await h.runtime.enqueue(conversation, turn('hi'));
      assert.equal(await collectText(stream), 'reply:hi');
      await waitFor(
        () => assert.deepStrictEqual(seen.at(-1), { type: 'idle' }),
        { interval: 25, signal: t.signal },
      );

      assert.deepStrictEqual(seen, [
        { type: 'active', activeFlags: [] },
        { type: 'idle' },
      ]);
    } finally {
      abort.abort();
      await done;
    }
  });
});

function availableSkillLines(prompt: LanguageModelV4Prompt): string[] {
  const system = prompt
    .flatMap((message) => (message.role === 'system' ? [message.content] : []))
    .join('\n');
  const [, catalog] = system.split('### Available skills\n');
  assert.ok(catalog, 'the system prompt lists no skills');
  return catalog.split('\n### How to use skills\n')[0].split('\n');
}

function sandboxWithFiles(files: Record<string, string>) {
  const environment = new VirtualSandboxEnvironment();
  return defineSandbox({
    open: async (chat) => {
      const backend = await environment.open(chat);
      for (const [path, content] of Object.entries(files)) {
        await backend.writeTextFile({ path, content });
      }
      return backend;
    },
    resume: (chat) => environment.resume(chat),
    delete: (chat) => environment.delete(chat),
  });
}

function promptRecordingModel(prompts: LanguageModelV4Prompt[]) {
  return new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      prompts.push(prompt);
      return { stream: buildStream(['ok']) };
    },
  });
}

describe('zukhruf runtime — skill limits', () => {
  it('lists a sandbox skill under its own name, its directory when unnamed, and a one-line description', async () => {
    const prompts: LanguageModelV4Prompt[] = [];
    const model = promptRecordingModel(prompts);
    const agentDeclaration = declaration(model);
    agentDeclaration.sandbox = sandboxWithFiles({
      '/workspace/skills/reports/SKILL.md':
        '---\nname: weekly-report\ndescription: Write the weekly report.\n---\n',
      '/workspace/skills/unnamed/SKILL.md':
        '---\ndescription: Use the directory name.\n---\n',
      '/workspace/skills/multi/SKILL.md':
        '---\nname: multi\ndescription: |\n  First line\n  second   line.\n---\n',
      '/workspace/skills/notes/README.md': 'A directory without SKILL.md.',
    });

    await using h = await harness(model, { declaration: agentDeclaration });
    await using worker = await h.runtime.work();
    const result = await h.runtime.enqueue(
      { chatId: 'skill-names', userId: 'u1' },
      turn('use a skill'),
    );
    const chunks = await Array.fromAsync(result.stream);

    const prompt = prompts.at(0);
    assert.ok(prompt);
    assert.deepEqual(availableSkillLines(prompt), [
      '- multi: First line second line. (file: skills/multi/SKILL.md)',
      '- unnamed: Use the directory name. (file: skills/unnamed/SKILL.md)',
      '- weekly-report: Write the weekly report. (file: skills/reports/SKILL.md)',
    ]);
    assert.deepEqual(
      chunks.filter((chunk) => chunk.type === 'data-warning'),
      [],
    );
  });

  it('leaves out a sandbox skill that fails to parse with a SkillLoadWarning while the turn runs', async (t) => {
    using warnings = new WarningsRecorder(t, getTestContext);
    const prompts: LanguageModelV4Prompt[] = [];
    const model = promptRecordingModel(prompts);
    const agentDeclaration = declaration(model);
    agentDeclaration.sandbox = sandboxWithFiles({
      '/workspace/skills/good/SKILL.md':
        '---\nname: good\ndescription: Loads.\n---\n',
      '/workspace/skills/long/SKILL.md': `---\nname: ${'n'.repeat(65)}\ndescription: Too long a name.\n---\n`,
      '/workspace/skills/bare/SKILL.md': '---\nname: bare\n---\n',
    });

    await using h = await harness(model, { declaration: agentDeclaration });
    await using worker = await h.runtime.work();
    const result = await h.runtime.enqueue(
      { chatId: 'skill-load-failures', userId: 'u1' },
      turn('use a skill'),
    );
    assert.equal(await collectText(result.stream), 'ok');
    await setImmediate();

    const prompt = prompts.at(0);
    assert.ok(prompt);
    assert.deepEqual(availableSkillLines(prompt), [
      '- good: Loads. (file: skills/good/SKILL.md)',
    ]);
    assert.deepEqual(
      warnings.list
        .filter(({ name }) => name === 'SkillLoadWarning')
        .map((warning) =>
          Object.assign({}, warning, { message: warning.message }),
        )
        .toSorted((left, right) => (left.message < right.message ? -1 : 1)),
      [
        {
          message:
            'Loading skill /workspace/skills/bare/SKILL.md failed, and the skills list leaves it out: missing field `description`',
          name: 'SkillLoadWarning',
          code: 'DEEPAGENTS_ZUKHRUF_SKILL_LOAD_FAILED',
          detail: 'skill: /workspace/skills/bare/SKILL.md',
        },
        {
          message:
            'Loading skill /workspace/skills/long/SKILL.md failed, and the skills list leaves it out: invalid name: exceeds maximum length of 64 characters',
          name: 'SkillLoadWarning',
          code: 'DEEPAGENTS_ZUKHRUF_SKILL_LOAD_FAILED',
          detail: 'skill: /workspace/skills/long/SKILL.md',
        },
      ],
    );
  });

  it('installs a selected plugin skill from its directory when its name differs, and leaves out one that fails to parse', async (t) => {
    using warnings = new WarningsRecorder(t, getTestContext);
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-plugin-skill-name-',
    );
    const reviewSkill = join(directory.path, 'review-code');
    const brokenSkill = join(directory.path, 'broken');
    const emptySkill = join(directory.path, 'empty');
    const otherSkill = join(directory.path, 'other');
    await Promise.all([
      mkdir(reviewSkill),
      mkdir(brokenSkill),
      mkdir(emptySkill),
      mkdir(otherSkill),
    ]);
    const reviewSkillMd =
      '---\nname: code-review\ndescription: Review code for correctness.\n---\n';
    await Promise.all([
      writeFile(join(reviewSkill, 'SKILL.md'), reviewSkillMd),
      writeFile(join(reviewSkill, 'checklist.md'), '- correctness'),
      writeFile(join(brokenSkill, 'SKILL.md'), '# no frontmatter'),
      writeFile(
        join(otherSkill, 'SKILL.md'),
        '---\nname: other\ndescription: Not selected.\n---\n',
      ),
      writeFile(join(otherSkill, 'notes.md'), 'other notes'),
    ]);

    const prompts: LanguageModelV4Prompt[] = [];
    const backends: ChatSandbox[] = [];
    const model = promptRecordingModel(prompts);
    const agentDeclaration = declaration(model);
    const environment = new VirtualSandboxEnvironment();
    agentDeclaration.sandbox = defineSandbox({
      open: async (chat) => {
        const backend = await environment.open(chat);
        backends.push(backend);
        return backend;
      },
      resume: (chat) => environment.resume(chat),
      delete: (chat) => environment.delete(chat),
    });
    agentDeclaration.skills = ['code-review'];

    await using h = await harness(model, {
      declaration: agentDeclaration,
      composition: () => ({
        definitions: [
          {
            name: 'review-skills',
            create: () => ({
              skills: [
                pathToFileURL(reviewSkill),
                pathToFileURL(brokenSkill),
                pathToFileURL(emptySkill),
                pathToFileURL(otherSkill),
              ],
            }),
          },
        ],
      }),
    });
    await using worker = await h.runtime.work();
    const result = await h.runtime.enqueue(
      { chatId: 'plugin-skill-names', userId: 'u1' },
      turn('review this'),
    );
    assert.equal(await collectText(result.stream), 'ok');

    const prompt = prompts.at(0);
    assert.ok(prompt);
    assert.deepEqual(availableSkillLines(prompt), [
      '- code-review: Review code for correctness. (file: skills/review-code/SKILL.md)',
    ]);
    const backend = backends.at(0);
    assert.ok(backend);
    assert.equal(
      await backend.readTextFile({
        path: '/workspace/skills/review-code/SKILL.md',
      }),
      reviewSkillMd,
    );
    assert.equal(
      await backend.readTextFile({
        path: '/workspace/skills/review-code/checklist.md',
      }),
      '- correctness',
    );
    for (const file of ['SKILL.md', 'notes.md']) {
      assert.equal(
        await backend.readTextFile({
          path: `/workspace/skills/other/${file}`,
        }),
        null,
      );
    }
    const brokenPath = join(brokenSkill, 'SKILL.md');
    const emptyPath = join(emptySkill, 'SKILL.md');
    assert.deepEqual(
      warnings.list
        .filter(({ name }) => name === 'SkillLoadWarning')
        .map((warning) =>
          Object.assign({}, warning, { message: warning.message }),
        ),
      [
        {
          message: `Loading skill ${brokenPath} failed, and the skills list leaves it out: missing YAML frontmatter delimited by ---`,
          name: 'SkillLoadWarning',
          code: 'DEEPAGENTS_ZUKHRUF_SKILL_LOAD_FAILED',
          detail: `skill: ${brokenPath}`,
        },
        {
          message: `Loading skill ${emptyPath} failed, and the skills list leaves it out: ENOENT: no such file or directory, open '${emptyPath}'`,
          name: 'SkillLoadWarning',
          code: 'DEEPAGENTS_ZUKHRUF_SKILL_LOAD_FAILED',
          detail: `skill: ${emptyPath}`,
        },
      ],
    );
  });

  it('streams one data-warning in each turn when the skills catalog exceeds its budget', async () => {
    const prompts: LanguageModelV4Prompt[] = [];
    const model = promptRecordingModel(prompts);
    const agentDeclaration = declaration(model);
    agentDeclaration.sandbox = sandboxWithFiles(
      Object.fromEntries(
        Array.from({ length: 300 }, (_, index) => {
          const name = `s${String(index).padStart(3, '0')}`;
          return [
            `/workspace/skills/${name}/SKILL.md`,
            `---\nname: ${name}\ndescription: Unused.\n---\n`,
          ];
        }),
      ),
    );

    await using h = await harness(model, { declaration: agentDeclaration });
    await using worker = await h.runtime.work();
    const conversation = { chatId: 'skill-budget', userId: 'u1' };
    const streamsOneBudgetWarning = async (input: string) => {
      const result = await h.runtime.enqueue(conversation, turn(input));
      const chunks = await Array.fromAsync(result.stream);

      assert.deepEqual(
        chunks.filter((chunk) => chunk.type === 'data-warning'),
        [
          {
            type: 'data-warning',
            data: {
              message:
                'Exceeded skills context budget. All skill descriptions were removed and 84 additional skills were not included in the model-visible skills list.',
            },
          },
        ],
      );
    };
    await streamsOneBudgetWarning('use a skill');
    await streamsOneBudgetWarning('use another skill');
    assert.equal(prompts.length, 2);
    for (const prompt of prompts) {
      assert.equal(availableSkillLines(prompt).length, 216);
    }
  });
});

function userTexts(prompt: LanguageModelV4Prompt | undefined): string[] {
  assert.ok(prompt, 'the model was not called');
  return prompt.flatMap((message) =>
    message.role === 'user'
      ? message.content.flatMap((part) =>
          part.type === 'text' ? [part.text] : [],
        )
      : [],
  );
}

function skillMd(name: string, body = `# ${name}`): string {
  return `---\nname: ${name}\ndescription: Use ${name}.\n---\n\n${body}`;
}

function skillBlock(name: string, contents: string): string {
  return `<skill>\n<name>${name}</name>\n<path>skills/${name}/SKILL.md</path>\n${contents}\n</skill>`;
}

async function sandboxSkills(
  environment: VirtualSandboxEnvironment,
  conversation: SandboxContext,
  names: readonly string[],
): Promise<void> {
  await using files = await environment.open(conversation);
  for (const name of names) {
    await files.writeTextFile({
      path: `/workspace/skills/${name}/SKILL.md`,
      content: skillMd(name),
    });
  }
}

function environmentSandbox(environment: VirtualSandboxEnvironment) {
  return defineSandbox({
    open: (chat) => environment.open(chat),
    resume: (chat) => environment.resume(chat),
    delete: (chat) => environment.delete(chat),
  });
}

describe('zukhruf runtime — explicit skill mentions', () => {
  it('injects each mentioned skill once, in catalog order, after the user message, and keeps it in history, which the session read leaves out', async () => {
    const prompts: LanguageModelV4Prompt[] = [];
    const model = promptRecordingModel(prompts);
    const environment = new VirtualSandboxEnvironment();
    const conversation = { chatId: 'skill-mentions', userId: 'u1' };
    await sandboxSkills(environment, conversation, ['alpha', 'beta', 'gamma']);
    const agentDeclaration = declaration(model);
    agentDeclaration.sandbox = environmentSandbox(environment);

    await using h = await harness(model, { declaration: agentDeclaration });
    await using worker = await h.runtime.work();
    const input = 'use $gamma and $alpha, then $gamma again';
    const first = await h.runtime.enqueue(conversation, turn(input));
    const chunks = await Array.fromAsync(first.stream);
    const second = await h.runtime.enqueue(conversation, turn('thanks'));
    assert.equal(await collectText(second.stream), 'ok');

    const injected = [
      input,
      skillBlock('alpha', skillMd('alpha')),
      skillBlock('gamma', skillMd('gamma')),
    ];
    assert.deepStrictEqual(userTexts(prompts[0]), injected);
    assert.deepStrictEqual(userTexts(prompts[1]), [...injected, 'thanks']);
    assert.deepStrictEqual(
      chunks.filter((chunk) => chunk.type === 'data-warning'),
      [],
    );
    const read = await h.runtime.observe(conversation).read();
    assert.deepStrictEqual(
      read.messages.flatMap(({ role, parts }) =>
        role === 'user'
          ? parts.flatMap((part) => (part.type === 'text' ? [part.text] : []))
          : [],
      ),
      [input, 'thanks'],
    );
  });

  it('selects a skill by plain name, linked path or code span, and ignores unknown and environment variable names', async () => {
    const prompts: LanguageModelV4Prompt[] = [];
    const model = promptRecordingModel(prompts);
    const environment = new VirtualSandboxEnvironment();
    const cases = [
      ['$unknown and $PATH', []],
      ['use $alpha.x now', ['alpha']],
      ['read [$anything](skills/beta/SKILL.md)', ['beta']],
      ['run `$gamma`', ['gamma']],
    ] as const;
    const conversations = cases.map((_, index) => ({
      chatId: `skill-selection-${index}`,
      userId: 'u1',
    }));
    for (const conversation of conversations) {
      await sandboxSkills(environment, conversation, [
        'alpha',
        'beta',
        'gamma',
      ]);
    }
    const agentDeclaration = declaration(model);
    agentDeclaration.sandbox = environmentSandbox(environment);

    await using h = await harness(model, { declaration: agentDeclaration });
    await using worker = await h.runtime.work();
    for (const [index, [input]] of cases.entries()) {
      const result = await h.runtime.enqueue(conversations[index], turn(input));
      assert.equal(await collectText(result.stream), 'ok');
    }

    assert.deepStrictEqual(
      prompts.map(userTexts),
      cases.map(([input, names]) => [
        input,
        ...names.map((name) => skillBlock(name, skillMd(name))),
      ]),
    );
  });

  it('warns about a mentioned skill whose SKILL.md is gone, leaves it out, and still injects the others', async () => {
    const prompts: LanguageModelV4Prompt[] = [];
    const model = promptRecordingModel(prompts);
    const environment = new VirtualSandboxEnvironment();
    const conversation = { chatId: 'skill-mention-missing', userId: 'u1' };
    await sandboxSkills(environment, conversation, ['alpha', 'beta']);
    const agentDeclaration = declaration(model);
    agentDeclaration.sandbox = environmentSandbox(environment);

    await using h = await harness(model, { declaration: agentDeclaration });
    await using worker = await h.runtime.work();
    const first = await h.runtime.enqueue(conversation, turn('hi'));
    assert.equal(await collectText(first.stream), 'ok');
    {
      await using files = await environment.open(conversation);
      assert.equal(
        await files.deleteFile({ path: '/workspace/skills/alpha/SKILL.md' }),
        true,
      );
    }
    const second = await h.runtime.enqueue(
      conversation,
      turn('$alpha and $beta'),
    );
    const chunks = await Array.fromAsync(second.stream);

    assert.deepStrictEqual(
      chunks.filter((chunk) => chunk.type === 'data-warning'),
      [
        {
          type: 'data-warning',
          data: {
            message:
              'Failed to load skill alpha at skills/alpha/SKILL.md: No such file or directory (os error 2)',
          },
        },
      ],
    );
    assert.deepStrictEqual(
      chunks.flatMap((chunk) =>
        chunk.type === 'text-delta' ? [chunk.delta] : [],
      ),
      ['ok'],
    );
    assert.deepStrictEqual(userTexts(prompts[1]), [
      'hi',
      '$alpha and $beta',
      skillBlock('beta', skillMd('beta')),
    ]);
  });

  it('injects no skill that only inter-agent mail mentions', async (t) => {
    const prompts: LanguageModelV4Prompt[] = [];
    const model = promptRecordingModel(prompts);
    const environment = new VirtualSandboxEnvironment();
    const conversation = { chatId: 'skill-mention-mail', userId: 'u1' };
    await sandboxSkills(environment, conversation, ['alpha']);
    const agentDeclaration = declaration(model);
    agentDeclaration.sandbox = environmentSandbox(environment);

    await using h = await harness(model, { declaration: agentDeclaration });
    await using worker = await h.runtime.work();
    const first = await h.runtime.enqueue(conversation, turn('hi'));
    assert.equal(await collectText(first.stream), 'ok');
    await h.runtime.deliver(
      createInterAgentCommunication({
        author: { chatId: 'skill-mention-mail-peer', userId: 'u1' },
        recipient: conversation,
        content: 'use $alpha',
      }),
      MessageDeliveryModes.TriggerTurn,
    );
    await waitFor(() => assert.equal(prompts.length, 2), {
      interval: 25,
      signal: t.signal,
    });

    const texts = userTexts(prompts[1]);
    assert.equal(texts.length, 2);
    assert.match(texts[1] ?? '', /Payload:\nuse \$alpha$/);
    assert.ok(!texts.some((text) => text.startsWith('<skill>')));
  });

  it('injects the mentioned skill again when the turn is regenerated', async () => {
    const prompts: LanguageModelV4Prompt[] = [];
    const model = promptRecordingModel(prompts);
    const environment = new VirtualSandboxEnvironment();
    const conversation = { chatId: 'skill-mention-regenerate', userId: 'u1' };
    await sandboxSkills(environment, conversation, ['alpha']);
    const agentDeclaration = declaration(model);
    agentDeclaration.sandbox = environmentSandbox(environment);

    await using h = await harness(model, { declaration: agentDeclaration });
    await using worker = await h.runtime.work();
    const request = turn('use $alpha');
    const first = await h.runtime.enqueue(conversation, request);
    assert.equal(await collectText(first.stream), 'ok');
    const regenerated = await h.runtime.enqueue(conversation, {
      message: request.message,
      trigger: 'regenerate-message',
    });
    assert.equal(await collectText(regenerated.stream), 'ok');

    const injected = ['use $alpha', skillBlock('alpha', skillMd('alpha'))];
    assert.deepStrictEqual(prompts.map(userTexts), [injected, injected]);
  });

  it('cuts a plugin skill at 8000 bytes with Codex’s warning and injects a sandbox skill whole', async () => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-plugin-skill-cut-',
    );
    const bigSkill = join(directory.path, 'big');
    await mkdir(bigSkill);
    const header = skillMd('big', '');
    const kept = header + 'x'.repeat(7999 - Buffer.byteLength(header));
    const bigMd = `${kept}é and more`;
    await writeFile(join(bigSkill, 'SKILL.md'), bigMd);
    const largeMd = skillMd('large', 'y'.repeat(9000));

    const prompts: LanguageModelV4Prompt[] = [];
    const model = promptRecordingModel(prompts);
    const environment = new VirtualSandboxEnvironment();
    const conversation = { chatId: 'skill-mention-plugin-cut', userId: 'u1' };
    {
      await using files = await environment.open(conversation);
      await files.writeTextFile({
        path: '/workspace/skills/large/SKILL.md',
        content: largeMd,
      });
    }
    const agentDeclaration = declaration(model);
    agentDeclaration.sandbox = environmentSandbox(environment);
    agentDeclaration.skills = ['big'];

    await using h = await harness(model, {
      declaration: agentDeclaration,
      composition: () => ({
        definitions: [
          {
            name: 'big-skills',
            create: () => ({ skills: [pathToFileURL(bigSkill)] }),
          },
        ],
      }),
    });
    await using worker = await h.runtime.work();
    const result = await h.runtime.enqueue(
      conversation,
      turn('use $big and $large'),
    );
    const chunks = await Array.fromAsync(result.stream);

    assert.deepStrictEqual(userTexts(prompts[0]), [
      'use $big and $large',
      skillBlock('large', largeMd),
      skillBlock('big', kept),
    ]);
    assert.deepStrictEqual(
      chunks.filter((chunk) => chunk.type === 'data-warning'),
      [
        {
          type: 'data-warning',
          data: {
            message:
              'Skill `big` exceeded the main prompt context limit and was truncated.',
          },
        },
      ],
    );
  });

  it('injects no skill that only a spawned child’s task mentions', async (t) => {
    const childPrompts: LanguageModelV4Prompt[] = [];
    const sandbox = sandboxWithFiles({
      '/workspace/skills/alpha/SKILL.md': skillMd('alpha'),
    });
    let rootCalls = 0;
    const rootModel = new MockLanguageModelV4({
      doStream: async () =>
        ++rootCalls === 1
          ? toolCallResult({
              toolCallId: 'spawn-1',
              toolName: 'spawn_agent',
              input: JSON.stringify({
                agent_type: 'worker',
                task_name: 'skilled',
                message: 'use $alpha',
                fork_turns: 'none',
              }),
            })
          : { stream: buildStream(['spawned']) },
    });
    const worker: AgentDeclaration = {
      name: 'worker',
      model: promptRecordingModel(childPrompts),
      sandbox,
      instructions: [],
    };
    const root: AgentDeclaration = {
      name: 'root',
      model: rootModel,
      sandbox,
      instructions: [],
      subagents: [worker],
    };

    await using h = await harness(rootModel, { declaration: root });
    await using _worker = await h.runtime.work();
    const result = await h.runtime.enqueue(
      { chatId: 'skill-mention-spawn', userId: 'u1' },
      turn('spawn a worker'),
    );
    assert.equal(await collectText(result.stream), 'spawned');
    await waitFor(() => assert.equal(childPrompts.length, 1), {
      interval: 25,
      signal: t.signal,
    });

    assert.deepStrictEqual(userTexts(childPrompts[0]), ['use $alpha']);
  });

  it('fails a turn whose mentioned SKILL.md the sandbox cannot read, without a warning, and keeps its message for the next turn', async (t) => {
    const prompts: LanguageModelV4Prompt[] = [];
    const model = promptRecordingModel(prompts);
    const environment = new VirtualSandboxEnvironment();
    const conversation = { chatId: 'skill-mention-read-error', userId: 'u1' };
    await sandboxSkills(environment, conversation, ['alpha']);
    let readsFail = false;
    const agentDeclaration = declaration(model);
    agentDeclaration.sandbox = defineSandbox({
      open: async (chat) => {
        const backend = await environment.open(chat);
        const readTextFile = backend.readTextFile.bind(backend);
        Object.assign(backend, {
          readTextFile: (input: Parameters<typeof readTextFile>[0]) =>
            readsFail && input.path === '/workspace/skills/alpha/SKILL.md'
              ? Promise.reject(new Error('sandbox read failed'))
              : readTextFile(input),
        });
        return backend;
      },
      resume: (chat) => environment.resume(chat),
      delete: (chat) => environment.delete(chat),
    });

    await using h = await harness(model, { declaration: agentDeclaration });
    await using worker = await h.runtime.work();
    const first = await h.runtime.enqueue(conversation, turn('hi'));
    assert.equal(await collectText(first.stream), 'ok');
    readsFail = true;
    const failed = await h.runtime.enqueue(conversation, turn('use $alpha'));
    const chunks = await Array.fromAsync(failed.stream);
    assert.equal(
      await waitForStatus(
        h.streamStore,
        failed.id,
        ['completed', 'failed'],
        t.signal,
      ),
      'failed',
    );
    const next = await h.runtime.enqueue(conversation, turn('next'));
    assert.equal(await collectText(next.stream), 'ok');

    assert.deepStrictEqual(
      chunks.filter((chunk) => chunk.type === 'data-warning'),
      [],
    );
    assert.equal(prompts.length, 2);
    assert.deepStrictEqual(userTexts(prompts[1]), ['hi', 'use $alpha', 'next']);
  });

  it('scans every text part of the user message', async () => {
    const prompts: LanguageModelV4Prompt[] = [];
    const model = promptRecordingModel(prompts);
    const environment = new VirtualSandboxEnvironment();
    const conversation = { chatId: 'skill-mention-parts', userId: 'u1' };
    await sandboxSkills(environment, conversation, ['alpha', 'beta']);
    const agentDeclaration = declaration(model);
    agentDeclaration.sandbox = environmentSandbox(environment);

    await using h = await harness(model, { declaration: agentDeclaration });
    await using worker = await h.runtime.work();
    const result = await h.runtime.enqueue(conversation, {
      message: {
        id: `message:${crypto.randomUUID()}`,
        role: 'user',
        parts: [
          { type: 'text', text: '$alpha' },
          { type: 'text', text: '$beta' },
        ],
      },
      trigger: 'submit-message',
    });
    assert.equal(await collectText(result.stream), 'ok');

    assert.deepStrictEqual(userTexts(prompts[0]), [
      '$alpha',
      '$beta',
      skillBlock('alpha', skillMd('alpha')),
      skillBlock('beta', skillMd('beta')),
    ]);
  });

  it('reads no skill that an assistant continuation mentions', async () => {
    const prompts: LanguageModelV4Prompt[] = [];
    const model = promptRecordingModel(prompts);
    const environment = new VirtualSandboxEnvironment();
    const conversation = { chatId: 'skill-mention-continuation', userId: 'u1' };
    await sandboxSkills(environment, conversation, ['alpha']);
    const agentDeclaration = declaration(model);
    agentDeclaration.sandbox = environmentSandbox(environment);

    await using h = await harness(model, { declaration: agentDeclaration });
    await using worker = await h.runtime.work();
    const first = await h.runtime.enqueue(conversation, turn('hi'));
    assert.equal(await collectText(first.stream), 'ok');
    {
      await using files = await environment.open(conversation);
      assert.equal(
        await files.deleteFile({ path: '/workspace/skills/alpha/SKILL.md' }),
        true,
      );
    }
    const continued = await h.runtime.enqueue(conversation, {
      message: {
        id: first.id,
        role: 'assistant',
        parts: [{ type: 'text', text: 'use $alpha' }],
      },
      trigger: 'submit-message',
    });
    const chunks = await Array.fromAsync(continued.stream);

    assert.deepStrictEqual(
      chunks.filter((chunk) => chunk.type === 'data-warning'),
      [],
    );
    assert.deepStrictEqual(userTexts(prompts[1]), ['hi']);
  });
});

const TURN_ABORTED =
  '<turn_aborted>\nThe user interrupted the previous turn on purpose. Any running unified exec processes may still be running in the background. If any tools/commands were aborted, they may have partially executed.\n</turn_aborted>';

/** A non-system message of a prompt: its role and each part, a text part as its text. */
function promptConversation(prompt: LanguageModelV4Prompt | undefined) {
  assert.ok(prompt, 'the model was not called');
  return prompt.flatMap((message) =>
    message.role === 'system'
      ? []
      : [
          {
            role: message.role,
            content: message.content.map((part) =>
              part.type === 'text' ? part.text : part.type,
            ),
          },
        ],
  );
}

/** A stored message: its role and each part but the step boundaries, a text part as its text. */
function storedConversation(messages: UIMessage[]) {
  return messages.map((message) => ({
    role: message.role,
    content: message.parts.flatMap((part) =>
      part.type === 'step-start' ? [] : [isTextUIPart(part) ? part.text : part],
    ),
  }));
}

/**
 * The first call streams `chunks`, then holds its stream open until the call
 * is aborted; every later call answers "ok".
 */
function interruptibleModel(
  prompts: LanguageModelV4Prompt[],
  chunks: LanguageModelV4StreamPart[],
) {
  return new MockLanguageModelV4({
    doStream: async ({ prompt, abortSignal }) => {
      prompts.push(prompt);
      if (prompts.length > 1) return { stream: buildStream(['ok']) };
      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            abortSignal?.addEventListener(
              'abort',
              () => controller.error(abortSignal.reason),
              { once: true },
            );
          },
        }),
      };
    },
  });
}

/** Reads `stream` until a chunk of `type` arrives; `rest` reads the remainder. */
async function readUntil(
  stream: ReadableStream<UIMessageChunk>,
  type: UIMessageChunk['type'],
): Promise<{ rest: Promise<void> }> {
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    assert.equal(done, false, `the stream ended before a ${type} chunk`);
    if (value.type === type) break;
  }
  return {
    rest: (async () => {
      while (!(await reader.read()).done);
    })(),
  };
}

describe('zukhruf runtime — interrupted turn marker', () => {
  it('records the partial answer, then the turn_aborted marker, before the next message when a turn is cancelled during its text', async (t) => {
    const prompts: LanguageModelV4Prompt[] = [];
    const model = interruptibleModel(prompts, [
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: 'partial' },
      { type: 'text-end', id: 't1' },
    ]);
    await using h = await harness(model);
    await using worker = await h.runtime.work();
    const conversation = { chatId: 'turn-aborted-text', userId: 'u1' };

    const cancelled = await h.runtime.enqueue(conversation, turn('go'));
    const { rest } = await readUntil(cancelled.stream, 'text-end');
    await h.runtime.observe(conversation).cancel();
    await rest;
    const next = await h.runtime.enqueue(conversation, turn('again'));
    assert.equal(await collectText(next.stream), 'ok');

    assert.equal(
      await waitForStatus(h.streamStore, cancelled.id, ['cancelled'], t.signal),
      'cancelled',
    );
    assert.deepStrictEqual(promptConversation(prompts[1]), [
      { role: 'user', content: ['go'] },
      { role: 'assistant', content: ['partial'] },
      { role: 'user', content: [TURN_ABORTED] },
      { role: 'user', content: ['again'] },
    ]);
    assert.deepStrictEqual(
      storedConversation(
        await h.runtime.observe(conversation).engine.getMessages(),
      ),
      [
        { role: 'user', content: ['go'] },
        { role: 'assistant', content: ['partial'] },
        { role: 'user', content: [TURN_ABORTED] },
        { role: 'user', content: ['again'] },
        { role: 'assistant', content: ['ok'] },
      ],
    );
  });

  it('records the turn_aborted marker as a user message of exactly one text part, tagged generic.turn_aborted', async () => {
    const prompts: LanguageModelV4Prompt[] = [];
    const model = interruptibleModel(prompts, [
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: 'partial' },
      { type: 'text-end', id: 't1' },
    ]);
    await using h = await harness(model);
    await using worker = await h.runtime.work();
    const conversation = { chatId: 'turn-aborted-shape', userId: 'u1' };

    const cancelled = await h.runtime.enqueue(conversation, turn('go'));
    const { rest } = await readUntil(cancelled.stream, 'text-end');
    await h.runtime.observe(conversation).cancel();
    await rest;
    const next = await h.runtime.enqueue(conversation, turn('again'));
    await collectText(next.stream);

    const marker = (
      await h.runtime.observe(conversation).engine.getMessages()
    ).at(2);
    assert.ok(marker, 'the chain holds no third message');
    assert.equal(marker.role, 'user');
    assert.deepStrictEqual(
      { parts: marker.parts, metadata: marker.metadata },
      {
        parts: [{ type: 'text', text: TURN_ABORTED }],
        metadata: { zukhruf: { contentKind: 'generic.turn_aborted' } },
      },
    );
  });

  it('settles a running tool call as aborted before the turn_aborted marker', async (t) => {
    const prompts: LanguageModelV4Prompt[] = [];
    const model = interruptibleModel(prompts, [
      {
        type: 'tool-call',
        toolCallId: 'slow-1',
        toolName: 'slow',
        input: JSON.stringify({}),
      },
      {
        type: 'finish',
        finishReason: { unified: 'tool-calls', raw: '' },
        usage,
      },
    ]);
    const started: PromiseWithResolvers<void> = Promise.withResolvers();
    await using h = await harness(model, {
      declaration: declaration(model, {
        slow: defineTool({
          inputSchema: z.object({}),
          execute: async (_, { abortSignal }) => {
            started.resolve();
            await nextEvent(new EventEmitter(), 'never', {
              signal: abortSignal,
            });
            return 'unreachable';
          },
        }),
      }),
    });
    await using worker = await h.runtime.work();
    const conversation = { chatId: 'turn-aborted-tool', userId: 'u1' };

    const cancelled = await h.runtime.enqueue(conversation, turn('go'));
    const rest = Array.fromAsync(cancelled.stream);
    await untilAborted(started.promise, t.signal);
    await h.runtime.observe(conversation).cancel();
    await rest;
    const next = await h.runtime.enqueue(conversation, turn('again'));
    assert.equal(await collectText(next.stream), 'ok');

    assert.deepStrictEqual(
      storedConversation(
        await h.runtime.observe(conversation).engine.getMessages(),
      ),
      [
        { role: 'user', content: ['go'] },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-slow',
              toolCallId: 'slow-1',
              state: 'output-error',
              input: {},
              errorText: 'aborted',
            },
          ],
        },
        { role: 'user', content: [TURN_ABORTED] },
        { role: 'user', content: ['again'] },
        { role: 'assistant', content: ['ok'] },
      ],
    );
    assert.deepStrictEqual(promptConversation(prompts[1]), [
      { role: 'user', content: ['go'] },
      { role: 'assistant', content: ['tool-call'] },
      { role: 'tool', content: ['tool-result'] },
      { role: 'user', content: [TURN_ABORTED] },
      { role: 'user', content: ['again'] },
    ]);
  });

  it('records only the message and the turn_aborted marker when a turn is cancelled before its first chunk', async (t) => {
    const prompts: LanguageModelV4Prompt[] = [];
    const model = interruptibleModel(prompts, []);
    await using h = await harness(model);
    await using worker = await h.runtime.work();
    const conversation = { chatId: 'turn-aborted-empty', userId: 'u1' };

    const cancelled = await h.runtime.enqueue(conversation, turn('go'));
    await waitFor(() => assert.equal(prompts.length, 1), {
      interval: 25,
      signal: t.signal,
    });
    await h.runtime.observe(conversation).cancel();
    await Array.fromAsync(cancelled.stream);
    const next = await h.runtime.enqueue(conversation, turn('again'));
    assert.equal(await collectText(next.stream), 'ok');

    assert.deepStrictEqual(promptConversation(prompts[1]), [
      { role: 'user', content: ['go'] },
      { role: 'user', content: [TURN_ABORTED] },
      { role: 'user', content: ['again'] },
    ]);
  });

  it('records no turn_aborted marker for a turn cancelled after it completed', async () => {
    const prompts: LanguageModelV4Prompt[] = [];
    const model = promptRecordingModel(prompts);
    await using h = await harness(model);
    await using worker = await h.runtime.work();
    const conversation = { chatId: 'turn-aborted-completed', userId: 'u1' };

    const completed = await h.runtime.enqueue(conversation, turn('go'));
    assert.equal(await collectText(completed.stream), 'ok');
    await h.runtime.observe(conversation).cancel(completed.id);
    const next = await h.runtime.enqueue(conversation, turn('again'));
    assert.equal(await collectText(next.stream), 'ok');

    assert.deepStrictEqual(promptConversation(prompts[1]), [
      { role: 'user', content: ['go'] },
      { role: 'assistant', content: ['ok'] },
      { role: 'user', content: ['again'] },
    ]);
  });

  it("records the turn_aborted marker in a sub-agent's history when its parent interrupts its running turn", async (t) => {
    const childPrompts: LanguageModelV4Prompt[] = [];
    const child: AgentDeclaration = {
      name: 'worker',
      model: interruptibleModel(childPrompts, []),
      sandbox: buildSandbox(),
      instructions: [],
    };
    const rootSteps = [
      toolCallResult({
        toolCallId: 'spawn-1',
        toolName: 'spawn_agent',
        input: JSON.stringify({
          agent_type: 'worker',
          task_name: 'blocked',
          message: 'go',
          fork_turns: 'none',
        }),
      }),
      { stream: buildStream(['spawned']) },
      toolCallResult({
        toolCallId: 'interrupt-1',
        toolName: 'interrupt_agent',
        input: JSON.stringify({ target: 'blocked' }),
      }),
      toolCallResult({
        toolCallId: 'followup-1',
        toolName: 'followup_task',
        input: JSON.stringify({ target: 'blocked', message: 'again' }),
      }),
    ];
    const rootModel = new MockLanguageModelV4({
      doStream: async () =>
        rootSteps.shift() ?? { stream: buildStream(['done']) },
    });
    const root: AgentDeclaration = {
      ...declaration(rootModel),
      name: 'root',
      subagents: [child],
    };
    await using h = await harness(rootModel, { declaration: root });
    await using worker = await h.runtime.work({ concurrency: 2 });
    const conversation = { chatId: 'turn-aborted-child', userId: 'u1' };

    const spawned = await h.runtime.enqueue(conversation, turn('spawn'));
    assert.equal(await collectText(spawned.stream), 'spawned');
    await waitFor(() => assert.equal(childPrompts.length, 1), {
      interval: 25,
      signal: t.signal,
    });
    const interrupted = await h.runtime.enqueue(conversation, turn('stop it'));
    assert.equal(await collectText(interrupted.stream), 'done');
    await waitFor(() => assert.equal(childPrompts.length, 2), {
      interval: 25,
      signal: t.signal,
    });

    const [task, marker, ...followups] = promptConversation(childPrompts[1]);
    assert.deepStrictEqual(
      {
        task,
        marker,
        followup: followups.at(0)?.role,
        rest: followups.slice(1),
      },
      {
        task: { role: 'user', content: ['go'] },
        marker: { role: 'user', content: [TURN_ABORTED] },
        followup: 'user',
        rest: [],
      },
    );
  });

  // Codex's interrupt_agent takes the child's turn through interrupt_task,
  // whose handle_task_abort records its pending initial input
  // (core/src/tasks/mod.rs), and an interrupted child never notifies its
  // parent (agent/status.rs is_final).
  it("records a sub-agent's queued task and the turn_aborted marker when its parent interrupts it before it starts, and sends the parent no final answer", async (t) => {
    const childPrompts: LanguageModelV4Prompt[] = [];
    const child: AgentDeclaration = {
      name: 'worker',
      model: new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          childPrompts.push(prompt);
          return { stream: buildStream(['child done']) };
        },
      }),
      sandbox: buildSandbox(),
      instructions: [],
    };
    const rootPrompts: LanguageModelV4Prompt[] = [];
    const rootSteps = [
      toolCallResult({
        toolCallId: 'spawn-1',
        toolName: 'spawn_agent',
        input: JSON.stringify({
          agent_type: 'worker',
          task_name: 'queued',
          message: 'go',
          fork_turns: 'none',
        }),
      }),
      toolCallResult({
        toolCallId: 'interrupt-1',
        toolName: 'interrupt_agent',
        input: JSON.stringify({ target: 'queued' }),
      }),
      { stream: buildStream(['interrupted']) },
      toolCallResult({
        toolCallId: 'followup-1',
        toolName: 'followup_task',
        input: JSON.stringify({ target: 'queued', message: 'again' }),
      }),
    ];
    const rootModel = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        rootPrompts.push(prompt);
        return rootSteps.shift() ?? { stream: buildStream(['done']) };
      },
    });
    const root: AgentDeclaration = {
      ...declaration(rootModel),
      name: 'root',
      subagents: [child],
    };
    await using h = await harness(rootModel, { declaration: root });
    // One slot: the root's turn holds it, so the child's first turn stays queued.
    await using worker = await h.runtime.work({ concurrency: 1 });
    const conversation = { chatId: 'queued-child-interrupt', userId: 'u1' };

    const interrupting = await h.runtime.enqueue(conversation, turn('spawn'));
    assert.equal(await collectText(interrupting.stream), 'interrupted');
    assert.deepStrictEqual(childPrompts, [], 'the child never ran its task');
    const interruptResult = JSON.stringify(rootPrompts[2]);
    assert.match(interruptResult, /"previous_status":"pending_init"/);
    assert.doesNotMatch(
      JSON.stringify(rootPrompts),
      /Message Type: FINAL_ANSWER/,
    );
    assert.equal(
      await h.mailboxStore.hasPending(conversation),
      false,
      'the interrupted child sends its parent no final answer',
    );

    const followup = await h.runtime.enqueue(conversation, turn('again'));
    assert.equal(await collectText(followup.stream), 'done');
    await waitFor(() => assert.equal(childPrompts.length, 1), {
      interval: 25,
      signal: t.signal,
    });

    const [task, marker, ...turns] = promptConversation(childPrompts[0]);
    assert.deepStrictEqual(
      { task, marker, next: turns.at(0)?.role, rest: turns.slice(1) },
      {
        task: { role: 'user', content: ['go'] },
        marker: { role: 'user', content: [TURN_ABORTED] },
        next: 'user',
        rest: [],
      },
    );
  });

  it('records no turn_aborted marker when the worker shuts down mid-turn', async (t) => {
    const prompts: LanguageModelV4Prompt[] = [];
    const model = interruptibleModel(prompts, [
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: 'partial' },
      { type: 'text-end', id: 't1' },
    ]);
    await using h = await harness(model);
    const worker = await h.runtime.work();
    const conversation = { chatId: 'turn-aborted-shutdown', userId: 'u1' };

    const suspended = await h.runtime.enqueue(conversation, turn('go'));
    const { rest } = await readUntil(suspended.stream, 'text-end');
    await h.boss.stop({ graceful: false });
    await rest;
    await worker[Symbol.asyncDispose]();
    await h.boss.start();
    await using restarted = await h.runtime.work();
    const next = await h.runtime.enqueue(conversation, turn('again'));
    assert.equal(await collectText(next.stream), 'ok');

    assert.equal(
      await waitForStatus(h.streamStore, suspended.id, ['cancelled'], t.signal),
      'cancelled',
    );
    assert.deepStrictEqual(promptConversation(prompts[1]), [
      { role: 'user', content: ['go'] },
      { role: 'assistant', content: ['partial'] },
      { role: 'user', content: ['again'] },
    ]);
  });
});
