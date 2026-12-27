import type {
  JSONSchema7,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import { PGlite } from '@electric-sql/pglite';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import { type UIMessage, isToolUIPart, simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import test from 'node:test';
import { PgBoss, fromPglite } from 'pg-boss';
import { z } from 'zod';

import {
  AgentRuntime,
  type ClientToolSet,
  PgBossTurnQueue,
  defineStack,
  defineTool,
} from '@deepagents/agent';
import { InMemoryContextStore, StreamStore } from '@deepagents/context';
import type { ConversationStatusEvent } from '@deepagents/sessions';
import { SqliteMailboxStore } from '@deepagents/team';

import { buildSandbox } from '../../testing/build-sandbox.fixture.ts';
import { ControlledAgentStorage } from '../../testing/controlled-agent-storage.fixture.ts';
import { streamsFor } from '../../testing/streams-for.fixture.ts';
import { usage } from '../../testing/usage.fixture.ts';
import { userTurn } from '../../testing/user-turn.fixture.ts';

const conversation = { chatId: 'parity-chat', userId: 'parity-user' };
const active = { type: 'active', activeFlags: [] } as const;
const idle = { type: 'idle' } as const;

/**
 * Ledger (#8799, strike 2 of one piece of knowledge): this literal and the one
 * in packages/eve/test/mirror.integration.test.ts are the same status sequence
 * for the same scripted turns (a plain turn, a tool call, an approval that
 * pauses then resumes, a user-input pause, a cancel), one per engine, because
 * eve ADR 0001 forbids either engine importing the other. Mirror every change
 * in both copies and name both files in the commit. Both engines stay, so the
 * copies end only by extraction at a third consumer.
 */
const statusParity: ConversationStatusEvent[] = [
  { type: 'change', conversation, status: active },
  { type: 'change', conversation, status: idle },
  { type: 'change', conversation, status: active },
  { type: 'change', conversation, status: idle },
  { type: 'change', conversation, status: active },
  {
    type: 'change',
    conversation,
    status: { type: 'active', activeFlags: ['waitingOnApproval'] },
  },
  { type: 'change', conversation, status: active },
  { type: 'change', conversation, status: idle },
  { type: 'change', conversation, status: active },
  {
    type: 'change',
    conversation,
    status: { type: 'active', activeFlags: ['waitingOnUserInput'] },
  },
  { type: 'change', conversation, status: active },
  { type: 'change', conversation, status: idle },
  { type: 'change', conversation, status: active },
  { type: 'change', conversation, status: idle },
];

const askInput: JSONSchema7 = {
  type: 'object',
  properties: { question: { type: 'string' } },
  required: ['question'],
};
const clientTools = {
  ask_question: {
    description: 'Ask the user a question',
    inputSchema: askInput,
  },
} satisfies ClientToolSet;

function reply(text: string, chunks: number): LanguageModelV4StreamPart[] {
  return [
    { type: 'text-start', id: 'text-1' },
    ...Array.from(
      { length: chunks },
      (_, index): LanguageModelV4StreamPart => ({
        type: 'text-delta',
        id: 'text-1',
        delta: `${text} ${index} `,
      }),
    ),
    { type: 'text-end', id: 'text-1' },
    { type: 'finish', finishReason: { unified: 'stop', raw: '' }, usage },
  ];
}

function call(
  prompt: LanguageModelV4Prompt,
  toolName: string,
  input: Record<string, unknown>,
): LanguageModelV4StreamPart[] {
  return [
    {
      type: 'tool-call',
      toolCallId: `call-${prompt.length}`,
      toolName,
      input: JSON.stringify(input),
    },
    { type: 'finish', finishReason: { unified: 'tool-calls', raw: '' }, usage },
  ];
}

/**
 * The scripted scenario of the eve mirror's parity test, by the last user
 * message: "tool" calls `lookup`, "approve" calls `send` (which asks for
 * approval), "ask" calls the client tool `ask_question`, "slow" streams 40
 * deltas 100 ms apart, anything else replies at once. A tool result gets a
 * plain reply.
 */
const model = new MockLanguageModelV4({
  doStream: async ({ prompt }) => {
    const last = prompt.at(-1);
    const text =
      last?.role === 'user'
        ? last.content
            .flatMap((part) => (part.type === 'text' ? [part.text] : []))
            .join('')
        : '';
    const slow = text === 'slow';
    const parts =
      last?.role === 'tool'
        ? reply('done', 1)
        : text === 'tool'
          ? call(prompt, 'lookup', { query: text })
          : text === 'approve'
            ? call(prompt, 'send', { to: text })
            : text === 'ask'
              ? call(prompt, 'ask_question', { question: 'Which one?' })
              : reply('word', slow ? 40 : 1);
    return {
      stream: simulateReadableStream({
        chunkDelayInMs: slow ? 100 : null,
        initialDelayInMs: null,
        chunks: [{ type: 'stream-start', warnings: [] }, ...parts],
      }),
    };
  },
});

async function runtimeHost() {
  await using resources = new AsyncDisposableStack();
  const pglite = resources.adopt(new PGlite(), (database) => database.close());
  const boss = resources.adopt(
    new PgBoss({ db: fromPglite(pglite), backend: 'pglite' }),
    (value) => value.stop({ graceful: false }),
  );
  boss.on('error', () => {});
  await boss.start();
  const queue = await PgBossTurnQueue.create(boss, {
    pollingIntervalSeconds: 0.5,
    schema: 'pgboss',
  });
  const streamsDatabase = resources.use(open(':memory:'));
  const mailboxDatabase = resources.use(open(':memory:'));
  SqliteMailboxStore.declaration.apply(mailboxDatabase, { rows: 'keep' });
  const agent = new AgentRuntime({
    name: 'parity-agent',
    model,
    sandbox: buildSandbox(),
    instructions: [],
    tools: {
      lookup: defineTool({
        description: 'Look something up.',
        inputSchema: z.object({ query: z.string() }),
        execute: async ({ query }) => ({ found: query }),
      }),
      send: defineTool({
        description: 'Send something; a person approves every call.',
        inputSchema: z.object({ to: z.string() }),
        execute: async ({ to }) => ({ sent: to }),
      }),
    },
    toolApproval: { send: 'user-approval' },
  });
  const runtime = resources.use(
    await agent.initialize(
      defineStack(async () => ({
        storage: new ControlledAgentStorage({
          store: new InMemoryContextStore(),
          streams: streamsFor(
            new StreamStore(new SqliteDatabase(streamsDatabase)),
          ),
          queue,
          mailboxStore: new SqliteMailboxStore(mailboxDatabase),
        }),
        clock: globalThis,
      })),
    ),
  );
  resources.use(await runtime.work());
  const owned = resources.move();
  return Object.assign(runtime, {
    async [Symbol.asyncDispose]() {
      await owned.disposeAsync();
    },
  });
}

/** The assistant head with its open tool call answered as `answer` does. */
function answered(
  head: UIMessage,
  answer: (
    part: Extract<UIMessage['parts'][number], { toolCallId: string }>,
  ) => UIMessage['parts'][number],
): UIMessage & { role: 'assistant' } {
  assert.equal(head.role, 'assistant');
  return {
    ...head,
    role: 'assistant',
    parts: head.parts.map((part) =>
      isToolUIPart(part) &&
      (part.state === 'approval-requested' || part.state === 'input-available')
        ? answer(part)
        : part,
    ),
  };
}

test('the old engine feeds the status sequence the eve mirror gives for the same scripted turns', async (t) => {
  await using runtime = await runtimeHost();
  const stop = new AbortController();
  const events: ConversationStatusEvent[] = [];
  const subscription = await runtime.subscribeConversationStatus(stop.signal);
  const reading = (async () => {
    for await (const event of subscription) {
      if (
        'conversation' in event &&
        event.conversation.chatId === conversation.chatId
      ) {
        events.push(event);
      }
    }
  })();
  try {
    const fed = (length: number) =>
      waitFor(async () => assert.equal(events.length, length), {
        signal: t.signal,
      });
    const head = async () => {
      const message = (
        await runtime.observe(conversation).engine.getMessages()
      ).at(-1);
      assert.ok(message);
      return message;
    };
    const send = (text: string) =>
      runtime.enqueue(conversation, {
        ...userTurn(`message:${crypto.randomUUID()}`, text),
        tools: clientTools,
      });

    await send('plain');
    await fed(2);
    await send('tool');
    await fed(4);
    await send('approve');
    await fed(6);
    await runtime.enqueue(conversation, {
      message: answered(await head(), (part) =>
        part.state === 'approval-requested'
          ? {
              ...part,
              state: 'approval-responded',
              approval: { ...part.approval, approved: true },
            }
          : part,
      ),
      tools: clientTools,
      trigger: 'submit-message',
    });
    await fed(8);
    await send('ask');
    await fed(10);
    await runtime.enqueue(conversation, {
      message: answered(await head(), (part) =>
        part.state === 'input-available'
          ? { ...part, state: 'output-available', output: 'the first' }
          : part,
      ),
      tools: clientTools,
      trigger: 'submit-message',
    });
    await fed(12);
    await send('slow');
    await fed(13);
    await runtime.observe(conversation).cancel();
    await fed(14);

    assert.deepEqual(events, statusParity);
  } finally {
    stop.abort();
    await reading.catch((error: unknown) => {
      if (!stop.signal.aborted) throw error;
    });
  }
});
