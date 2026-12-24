import { type UIMessage, readUIMessageStream } from 'ai';
import type { SessionEvent } from 'eve/client';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';

import { isRecord } from '@deepagents/context';
import {
  type ChannelMessageMetadata,
  toUIMessageStream,
} from '@deepagents/eve/channel';

const sessionEvent = z.custom<SessionEvent>(isRecord);

/**
 * Each fixture is one session's whole event stream, read back with
 * `session.stream({ startIndex: 0, follow: false })` from `eve dev` (eve 1.16.0)
 * running an agent on a scripted `MockLanguageModelV4`.
 */
async function recorded(name: string): Promise<SessionEvent[]> {
  const text = await readFile(
    join(import.meta.dirname, 'ui-stream-fixtures', `${name}.ndjson`),
    'utf8',
  );
  return text
    .trim()
    .split('\n')
    .map((line) => sessionEvent.parse(JSON.parse(line)));
}

type ChannelMessage = UIMessage<ChannelMessageMetadata>;

const channelMessage = z.custom<ChannelMessage>(isRecord);

/** The messages a client rebuilds from the stream, as useChat does, each as the wire holds it. */
async function rebuild(
  events: readonly SessionEvent[],
  message?: ChannelMessage,
): Promise<ChannelMessage[]> {
  const stream = toUIMessageStream(ReadableStream.from(events), {
    messageId: 'assistant-1',
  });
  return Array.fromAsync(
    readUIMessageStream({
      stream,
      // readUIMessageStream updates the message it continues in place.
      message: structuredClone(message),
      terminateOnError: true,
    }),
    (snapshot) => channelMessage.parse(JSON.parse(JSON.stringify(snapshot))),
  );
}

function last(messages: readonly ChannelMessage[]): ChannelMessage {
  const message = messages.at(-1);
  assert.ok(message, 'the stream rebuilt no message');
  return message;
}

/** The events of the request that answers the approval: from the answer's delivery on. */
function answerWindow(events: readonly SessionEvent[]) {
  const admitted = events.flatMap((event, index) =>
    event.type === 'delivery.admitted' ? [index] : [],
  );
  const start = admitted[1];
  assert.notStrictEqual(
    start,
    undefined,
    'the fixture holds no second delivery',
  );
  return events.slice(start);
}

function approvalIdIn(events: readonly SessionEvent[]): string {
  const opened = events.find((event) => event.type === 'interaction.opened');
  assert.strictEqual(opened?.type, 'interaction.opened');
  return opened.data.interactionId;
}

const stepUsage = {
  inputTokens: 12,
  inputTokenDetails: {
    noCacheTokens: 8,
    cacheReadTokens: 4,
    cacheWriteTokens: 0,
  },
  outputTokens: 6,
  totalTokens: 18,
};

const twoStepUsage = {
  inputTokens: 24,
  inputTokenDetails: {
    noCacheTokens: 16,
    cacheReadTokens: 8,
    cacheWriteTokens: 0,
  },
  outputTokens: 12,
  totalTokens: 36,
};

test('a plain text turn rebuilds its text and the usage metadata', async () => {
  const events = await recorded('plain-text');

  const message = last(await rebuild(events));

  assert.deepStrictEqual(message, {
    id: 'assistant-1',
    role: 'assistant',
    metadata: { finishReason: 'stop', usage: stepUsage, totalUsage: stepUsage },
    parts: [
      { type: 'step-start' },
      {
        type: 'text',
        text: 'Hello **world**, see [docs](https://example.com).',
        state: 'done',
      },
    ],
  });
});

test('reasoning rebuilds as a reasoning part before the text', async () => {
  const events = await recorded('reasoning');

  const message = last(await rebuild(events));

  assert.deepStrictEqual(message.parts, [
    { type: 'step-start' },
    {
      type: 'reasoning',
      id: 'run_0.0',
      text: 'Thinking it through.',
      state: 'done',
    },
    { type: 'text', text: 'The answer is 42.', state: 'done' },
  ]);
});

test('a tool call streams its input, then its output, and the turn totals both steps', async () => {
  const events = await recorded('tool-output');

  const messages = await rebuild(events);

  const states = messages.flatMap((message) =>
    message.parts.flatMap((part) =>
      part.type === 'tool-lookup' ? [part.state] : [],
    ),
  );
  assert.deepStrictEqual(
    states.filter((state, index) => state !== states[index - 1]),
    ['input-streaming', 'input-available', 'output-available'],
  );
  const message = last(messages);
  assert.deepStrictEqual(message.parts, [
    { type: 'step-start' },
    {
      type: 'tool-lookup',
      toolCallId: 'call_lookup',
      state: 'output-available',
      input: { q: 'orders' },
      output: { rows: 3, q: 'orders' },
    },
    { type: 'data-note', id: 'note-1', data: { text: 'looked up orders' } },
    { type: 'step-start' },
    { type: 'text', text: 'Found 3 rows.', state: 'done' },
  ]);
  assert.deepStrictEqual(message.metadata, {
    finishReason: 'stop',
    usage: stepUsage,
    totalUsage: twoStepUsage,
  });
});

test('a failing tool rebuilds as output-error with the text the old engine stores', async () => {
  const events = await recorded('tool-error');

  const message = last(await rebuild(events));

  assert.deepStrictEqual(message.parts, [
    { type: 'step-start' },
    {
      type: 'tool-broken',
      toolCallId: 'call_broken',
      state: 'output-error',
      input: { why: 'boom' },
      errorText: 'Error: broken: boom',
    },
    { type: 'step-start' },
    { type: 'text', text: 'The tool failed.', state: 'done' },
  ]);
});

test('an approved call pauses at approval-requested, and the answer request runs it', async () => {
  const events = await recorded('approval-approved');
  const approvalId = approvalIdIn(events);

  const paused = last(await rebuild(events));
  const answered = last(await rebuild(answerWindow(events), paused));

  assert.deepStrictEqual(paused.parts, [
    { type: 'step-start' },
    {
      type: 'tool-deploy',
      toolCallId: 'call_deploy',
      state: 'approval-requested',
      input: { env: 'prod' },
      approval: { id: approvalId },
    },
  ]);
  assert.deepStrictEqual(paused.metadata, {
    finishReason: 'tool-calls',
    usage: stepUsage,
    totalUsage: stepUsage,
  });
  assert.deepStrictEqual(answered.parts, [
    { type: 'step-start' },
    {
      type: 'tool-deploy',
      toolCallId: 'call_deploy',
      state: 'output-available',
      input: { env: 'prod' },
      output: { deployed: 'prod' },
      approval: { id: approvalId, approved: true },
    },
    { type: 'step-start' },
    { type: 'text', text: 'Deploy finished.', state: 'done' },
  ]);
});

test('a denied call rebuilds as output-denied with the approval refused', async () => {
  const events = await recorded('approval-denied');
  const approvalId = approvalIdIn(events);

  const paused = last(await rebuild(events));
  const answered = last(await rebuild(answerWindow(events), paused));

  assert.deepStrictEqual(answered.parts, [
    { type: 'step-start' },
    {
      type: 'tool-deploy',
      toolCallId: 'call_deploy',
      state: 'output-denied',
      input: { env: 'prod' },
      approval: { id: approvalId, approved: false },
    },
    { type: 'step-start' },
    { type: 'text', text: 'Deploy finished.', state: 'done' },
  ]);
});

test('a data part a tool writes keeps its kind, id and value', async () => {
  const events = await recorded('tool-output');

  const message = last(await rebuild(events));

  assert.deepStrictEqual(
    message.parts.filter((part) => part.type.startsWith('data-')),
    [{ type: 'data-note', id: 'note-1', data: { text: 'looked up orders' } }],
  );
});

test('a turn cancelled mid-stream keeps the streamed text and ends at abort', async () => {
  const events = await recorded('cancelled');

  const chunks = await Array.fromAsync(
    toUIMessageStream(ReadableStream.from(events), {
      messageId: 'assistant-1',
    }),
  );
  const message = last(await rebuild(events));

  assert.deepStrictEqual(chunks.at(-1), { type: 'abort' });
  assert.equal(
    chunks.some((chunk) => chunk.type === 'finish'),
    false,
  );
  assert.deepStrictEqual(message, {
    id: 'assistant-1',
    role: 'assistant',
    parts: [
      { type: 'step-start' },
      { type: 'text', text: 'Partial answer', state: 'done' },
    ],
  });
});
