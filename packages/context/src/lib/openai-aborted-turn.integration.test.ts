import { createOpenAI } from '@ai-sdk/openai';
import { Latch, untilAborted } from '@zukhruf/async';
import { describe, it } from '@zukhruf/parameterized-test';
import { Msw } from '@zukhruf/testing/msw';
import { type UIMessage, type UIMessageChunk, isToolUIPart, tool } from 'ai';
import { HttpResponse, http } from 'msw';
import assert from 'node:assert/strict';
import { z } from 'zod';

import {
  type ChatMessage,
  ContextEngine,
  type ContextStore,
  InMemoryContextStore,
  agent,
  assistant,
  chat,
  user,
} from '@deepagents/context';

import { buildSandbox } from '../testing/build-sandbox.fixture.ts';

const sandbox = await buildSandbox();
const msw = new Msw();
const openai = createOpenAI({ apiKey: 'fixture' });

const requestBody = z.looseObject({ input: z.array(z.unknown()) });

const created = {
  type: 'response.created',
  response: { id: 'resp_1', created_at: 0, model: 'gpt-6.1-sol' },
};
const completed = {
  type: 'response.completed',
  response: { usage: { input_tokens: 1, output_tokens: 1 } },
};
const responseFailed = {
  type: 'response.failed',
  sequence_number: 9,
  response: { error: { code: 'server_error', message: 'boom' } },
};
const responseFailedAtTokenLimit = {
  type: 'response.failed',
  sequence_number: 9,
  response: {
    error: { code: 'server_error', message: 'boom' },
    incomplete_details: { reason: 'max_output_tokens' },
  },
};
const responseIncomplete = {
  type: 'response.incomplete',
  sequence_number: 9,
  response: {
    id: 'resp_1',
    status: 'incomplete',
    error: null,
    incomplete_details: { reason: 'max_output_tokens' },
    usage: { input_tokens: 1, output_tokens: 1 },
  },
};
const errorFrame = {
  type: 'error',
  sequence_number: 9,
  error: {
    type: 'server_error',
    code: 'server_error',
    message: 'boom',
    param: null,
  },
};

function reasoningItem(outputIndex: number, id: string) {
  return [
    {
      type: 'response.output_item.added',
      output_index: outputIndex,
      item: { type: 'reasoning', id, encrypted_content: null },
    },
    {
      type: 'response.reasoning_summary_part.added',
      item_id: id,
      summary_index: 0,
    },
    {
      type: 'response.reasoning_summary_text.delta',
      item_id: id,
      summary_index: 0,
      delta: 'Thinking. ',
    },
    {
      type: 'response.reasoning_summary_part.done',
      item_id: id,
      summary_index: 0,
    },
    {
      type: 'response.output_item.done',
      output_index: outputIndex,
      item: { type: 'reasoning', id, encrypted_content: null },
    },
  ];
}

/** The space ends the word, so the default `smoothStream()` passes it on. */
function openText(outputIndex: number, id: string, delta: string) {
  return [
    {
      type: 'response.output_item.added',
      output_index: outputIndex,
      item: { type: 'message', id },
    },
    {
      type: 'response.output_text.delta',
      item_id: id,
      output_index: outputIndex,
      delta,
    },
  ];
}

function functionCall(outputIndex: number, callId: string, name: string) {
  const item = {
    type: 'function_call',
    id: `fc_${callId}`,
    call_id: callId,
    name,
    arguments: '{}',
  };
  return [
    {
      type: 'response.output_item.added',
      output_index: outputIndex,
      item: { ...item, arguments: '', status: 'in_progress' },
    },
    {
      type: 'response.output_item.done',
      output_index: outputIndex,
      item: { ...item, status: 'completed' },
    },
  ];
}

function webSearch(outputIndex: number, id: string) {
  return [
    {
      type: 'response.output_item.added',
      output_index: outputIndex,
      item: { type: 'web_search_call', id, status: 'in_progress' },
    },
    {
      type: 'response.output_item.done',
      output_index: outputIndex,
      item: {
        type: 'web_search_call',
        id,
        status: 'completed',
        action: { type: 'search', query: 'weather', queries: ['weather'] },
      },
    },
  ];
}

const nextAnswer = [created, ...openText(0, 'msg_next', 'Fine '), completed];

type WireEvent = Readonly<Record<string, unknown>>;
const terminalEvents: readonly WireEvent[] = [
  completed,
  responseFailed,
  responseFailedAtTokenLimit,
  responseIncomplete,
  errorFrame,
];
/**
 * Answers each Responses request with the next of `answers`. Events that hold
 * a terminal event end their body. Others leave it open: `connections` ends
 * it from the provider's side, and an aborted request fails it, as a real
 * connection does.
 */
function interceptOpenAI(...answers: Array<readonly WireEvent[]>) {
  const bodies: Array<z.infer<typeof requestBody>> = [];
  const connections: Array<ReadableStreamDefaultController<Uint8Array>> = [];
  const { cleanup } = msw.intercept(
    http.post('https://api.openai.com/v1/responses', async ({ request }) => {
      const events = answers[bodies.length];
      bodies.push(requestBody.parse(await request.json()));
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          connections.push(controller);
          for (const event of events) {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify(event)}\n\n`),
            );
          }
          if (events.some((event) => terminalEvents.includes(event))) {
            controller.close();
            return;
          }
          request.signal.addEventListener('abort', () => {
            controller.error(request.signal.reason);
          });
        },
      });
      return new HttpResponse(body, {
        headers: { 'content-type': 'text/event-stream' },
      });
    }),
  );
  return { bodies, connections, [Symbol.asyncDispose]: cleanup };
}

const tools = {
  lookup: tool({
    inputSchema: z.object({}),
    execute: async () => 'found',
  }),
  hang: tool({
    inputSchema: z.object({}),
    execute: async (_input, { abortSignal }) =>
      untilAborted(new Promise<string>(() => {}), abortSignal),
  }),
  report: tool({
    inputSchema: z.object({}),
    async *execute(_input, { abortSignal }) {
      yield 'half a report';
      await untilAborted(new Promise<string>(() => {}), abortSignal);
    },
  }),
  publish: tool({
    inputSchema: z.object({}),
    execute: async () => 'published',
  }),
  audit: tool({
    inputSchema: z.object({}),
    execute: async () => 'audited',
  }),
  erase: tool({
    inputSchema: z.object({}),
    execute: async () => 'erased',
  }),
  pick_file: tool({
    inputSchema: z.object({}),
    outputSchema: z.string(),
  }),
  web_search: openai.tools.webSearch(),
};

function openChat(store: ContextStore) {
  return new ContextEngine({ store, chatId: 'chat', userId: 'user' });
}

async function startTurn(store: ContextStore, input: ChatMessage) {
  const context = openChat(store);
  await context.continue(input);
  const abort = new AbortController();
  const stream = await chat(
    agent({
      name: 'assistant',
      context,
      sandbox,
      tools,
      toolApproval: {
        publish: 'user-approval',
        audit: 'approved',
        erase: 'denied',
      },
      model: openai('gpt-6.1-sol'),
    }),
    { abortSignal: abort.signal },
  );
  return {
    stream,
    stop: () => {
      abort.abort();
    },
  };
}

async function completeTurn(store: ContextStore, input: ChatMessage) {
  const { stream } = await startTurn(store, input);
  await Array.fromAsync(stream);
}

async function readUntil(
  stream: ReadableStream<UIMessageChunk>,
  reached: (chunk: UIMessageChunk) => boolean,
) {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      assert.ok(!done, 'the turn ended before the awaited chunk');
      if (reached(value)) return;
    }
  } finally {
    reader.releaseLock();
  }
}

const isText = (chunk: UIMessageChunk) => chunk.type === 'text-delta';

async function storedReply(store: ContextStore): Promise<UIMessage> {
  const reply = (await openChat(store).getMessages()).at(-1);
  assert.ok(reply);
  assert.equal(reply.role, 'assistant');
  return reply;
}

const userInput = (text: string) => ({
  role: 'user',
  content: [{ type: 'input_text', text }],
});
const functionCallInput = (callId: string, name: string) => ({
  type: 'function_call',
  call_id: callId,
  name,
  arguments: '{}',
});
const functionOutput = (callId: string, output: string) => ({
  type: 'function_call_output',
  call_id: callId,
  output,
});

describe('the request after an OpenAI turn that was cut', () => {
  void it.each(
    [
      {
        name: 'a stop',
        cut: async ({
          stream,
          stop,
        }: Awaited<ReturnType<typeof startTurn>>) => {
          stop();
          await assert.rejects(Array.fromAsync(stream), { name: 'AbortError' });
        },
      },
      {
        name: "a consumer's cancel",
        cut: async ({ stream }: Awaited<ReturnType<typeof startTurn>>) => {
          await stream.cancel();
        },
      },
    ],
    ({ name, cut }) =>
      it(`holds the partial answer and no item reference after ${name}`, async () => {
        await using api = interceptOpenAI(
          [
            created,
            ...reasoningItem(0, 'rs_cut'),
            ...openText(1, 'msg_cut', 'Once '),
          ],
          nextAnswer,
        );
        const store = new InMemoryContextStore();
        const turn = await startTurn(store, user('tell a story'));
        await readUntil(turn.stream, isText);

        await cut(turn);
        await completeTurn(store, user('go on'));

        assert.deepStrictEqual(api.bodies[1], {
          ...api.bodies[0],
          input: [
            ...api.bodies[0].input,
            { role: 'assistant', content: 'Once ' },
            userInput('go on'),
          ],
        });
      }),
  );

  void it.each(
    [
      {
        name: 'closes early',
        end: (body: ReadableStreamDefaultController<Uint8Array>) => {
          body.close();
        },
      },
      {
        name: 'fails',
        end: (body: ReadableStreamDefaultController<Uint8Array>) => {
          body.error(new TypeError('terminated'));
        },
      },
    ],
    ({ name, end }) =>
      it(`refers only to the finished step when the connection of the next step ${name}`, async () => {
        const cutStep = [
          created,
          ...reasoningItem(0, 'rs_cut'),
          ...openText(1, 'msg_cut', 'Once '),
        ];
        await using api = interceptOpenAI(
          [
            created,
            ...reasoningItem(0, 'rs_finished'),
            ...functionCall(1, 'call_1', 'lookup'),
            completed,
          ],
          cutStep,
          nextAnswer,
        );
        const store = new InMemoryContextStore();
        const turn = await startTurn(store, user('tell a story'));
        await readUntil(turn.stream, isText);

        end(api.connections[1]);
        await Array.fromAsync(turn.stream);
        await completeTurn(store, user('go on'));

        assert.deepStrictEqual(api.bodies[2], {
          ...api.bodies[0],
          input: [
            ...api.bodies[0].input,
            { type: 'item_reference', id: 'rs_finished' },
            functionCallInput('call_1', 'lookup'),
            functionOutput('call_1', 'found'),
            { role: 'assistant', content: 'Once ' },
            userInput('go on'),
          ],
        });
      }),
  );

  it('holds no empty answer when the connection fails before the first word', async () => {
    const [messageAdded] = openText(1, 'msg_cut', '');
    await using api = interceptOpenAI(
      [created, ...reasoningItem(0, 'rs_cut'), messageAdded],
      nextAnswer,
    );
    const store = new InMemoryContextStore();
    const turn = await startTurn(store, user('tell a story'));
    await readUntil(turn.stream, (chunk) => chunk.type === 'text-start');

    api.connections[0].error(new TypeError('terminated'));
    await Array.fromAsync(turn.stream);
    await completeTurn(store, user('go on'));

    assert.deepStrictEqual(api.bodies[1], {
      ...api.bodies[0],
      input: [...api.bodies[0].input, userInput('go on')],
    });
  });

  it('holds no assistant message when a stop leaves only the step boundary, before the first word', async () => {
    const [messageAdded] = openText(0, 'msg_cut', '');
    await using api = interceptOpenAI([created, messageAdded], nextAnswer);
    const store = new InMemoryContextStore();
    const turn = await startTurn(store, user('tell a story'));
    await readUntil(turn.stream, (chunk) => chunk.type === 'text-start');

    turn.stop();
    await assert.rejects(Array.fromAsync(turn.stream), { name: 'AbortError' });
    const { parts } = await storedReply(store);
    await completeTurn(store, user('go on'));

    assert.deepStrictEqual(parts, [{ type: 'step-start' }]);
    assert.deepStrictEqual(api.bodies[1], {
      ...api.bodies[0],
      input: [...api.bodies[0].input, userInput('go on')],
    });
  });

  it('holds no assistant message when a stop leaves only the step boundary, after a hosted web search', async () => {
    await using api = interceptOpenAI(
      [created, ...webSearch(0, 'ws_cut')],
      nextAnswer,
    );
    const store = new InMemoryContextStore();
    const turn = await startTurn(store, user('search'));
    await readUntil(
      turn.stream,
      (chunk) => chunk.type === 'tool-output-available',
    );

    turn.stop();
    await assert.rejects(Array.fromAsync(turn.stream), { name: 'AbortError' });
    const { parts } = await storedReply(store);
    await completeTurn(store, user('go on'));

    assert.deepStrictEqual(parts, [{ type: 'step-start' }]);
    assert.deepStrictEqual(api.bodies[1], {
      ...api.bodies[0],
      input: [...api.bodies[0].input, userInput('go on')],
    });
  });

  it('refers to the empty message of a finished step when a stop cuts the next step before its first word', async () => {
    const [messageAdded] = openText(1, 'msg_finished', '');
    const [cutMessageAdded] = openText(0, 'msg_cut', '');
    await using api = interceptOpenAI(
      [
        created,
        ...reasoningItem(0, 'rs_finished'),
        messageAdded,
        {
          type: 'response.output_item.done',
          output_index: 1,
          item: { type: 'message', id: 'msg_finished' },
        },
        ...functionCall(2, 'call_1', 'lookup'),
        completed,
      ],
      [created, cutMessageAdded],
      nextAnswer,
    );
    const store = new InMemoryContextStore();
    const turn = await startTurn(store, user('look it up'));
    await readUntil(turn.stream, (chunk) => chunk.type === 'finish-step');
    await readUntil(turn.stream, (chunk) => chunk.type === 'text-start');

    turn.stop();
    await assert.rejects(Array.fromAsync(turn.stream), { name: 'AbortError' });
    await completeTurn(store, user('go on'));

    assert.deepStrictEqual(api.bodies[2], {
      ...api.bodies[0],
      input: [
        ...api.bodies[0].input,
        { type: 'item_reference', id: 'rs_finished' },
        { type: 'item_reference', id: 'msg_finished' },
        functionCallInput('call_1', 'lookup'),
        functionOutput('call_1', 'found'),
        userInput('go on'),
      ],
    });
  });

  it('refers only to the finished step and sends the call that a stop cut as aborted', async () => {
    await using api = interceptOpenAI(
      [
        created,
        ...reasoningItem(0, 'rs_finished'),
        ...functionCall(1, 'call_1', 'lookup'),
        completed,
      ],
      [
        created,
        ...reasoningItem(0, 'rs_cut'),
        ...functionCall(1, 'call_2', 'hang'),
        completed,
      ],
      nextAnswer,
    );
    const store = new InMemoryContextStore();
    const turn = await startTurn(store, user('look it up'));
    await readUntil(
      turn.stream,
      (chunk) =>
        chunk.type === 'tool-input-available' && chunk.toolName === 'hang',
    );

    turn.stop();
    await assert.rejects(Array.fromAsync(turn.stream), { name: 'AbortError' });
    await completeTurn(store, user('go on'));

    assert.deepStrictEqual(api.bodies[2], {
      ...api.bodies[0],
      input: [
        ...api.bodies[0].input,
        { type: 'item_reference', id: 'rs_finished' },
        functionCallInput('call_1', 'lookup'),
        functionOutput('call_1', 'found'),
        functionCallInput('call_2', 'hang'),
        functionOutput('call_2', '{"error":"aborted"}'),
        userInput('go on'),
      ],
    });
  });

  it('refers to the step that asked for approval when the approved continuation is stopped', async () => {
    await using api = interceptOpenAI(
      [
        created,
        ...reasoningItem(0, 'rs_finished'),
        ...functionCall(1, 'call_1', 'publish'),
        completed,
      ],
      [
        created,
        ...reasoningItem(0, 'rs_cut'),
        ...openText(1, 'msg_cut', 'Once '),
      ],
      nextAnswer,
    );
    const store = new InMemoryContextStore();
    await completeTurn(store, user('publish it'));
    const waiting = await storedReply(store);
    const turn = await startTurn(
      store,
      assistant({
        ...waiting,
        parts: waiting.parts.map((part) =>
          isToolUIPart(part) && part.state === 'approval-requested'
            ? {
                ...part,
                state: 'approval-responded',
                approval: { id: part.approval.id, approved: true },
              }
            : part,
        ),
      }),
    );
    await readUntil(turn.stream, isText);

    turn.stop();
    await assert.rejects(Array.fromAsync(turn.stream), { name: 'AbortError' });
    await completeTurn(store, user('go on'));

    assert.deepStrictEqual(api.bodies[2], {
      ...api.bodies[0],
      input: [
        ...api.bodies[0].input,
        { type: 'item_reference', id: 'rs_finished' },
        functionCallInput('call_1', 'publish'),
        functionOutput('call_1', 'published'),
        { role: 'assistant', content: 'Once ' },
        userInput('go on'),
      ],
    });
  });

  it('sends a call that a stop cut during a preliminary output as aborted', async () => {
    await using api = interceptOpenAI(
      [
        created,
        ...reasoningItem(0, 'rs_cut'),
        ...functionCall(1, 'call_1', 'report'),
        completed,
      ],
      nextAnswer,
    );
    const store = new InMemoryContextStore();
    const turn = await startTurn(store, user('report'));
    await readUntil(
      turn.stream,
      (chunk) => chunk.type === 'tool-output-available',
    );

    turn.stop();
    await assert.rejects(Array.fromAsync(turn.stream), { name: 'AbortError' });
    await completeTurn(store, user('go on'));

    assert.deepStrictEqual(api.bodies[1], {
      ...api.bodies[0],
      input: [
        ...api.bodies[0].input,
        functionCallInput('call_1', 'report'),
        functionOutput('call_1', '{"error":"aborted"}'),
        userInput('go on'),
      ],
    });
  });

  it('refers to the hosted web search of the finished step, and the stored chat loses the search of the step that a stop cut', async () => {
    await using api = interceptOpenAI(
      [
        created,
        ...webSearch(0, 'ws_finished'),
        ...functionCall(1, 'call_1', 'lookup'),
        completed,
      ],
      [
        created,
        ...reasoningItem(0, 'rs_cut'),
        ...webSearch(1, 'ws_cut'),
        ...openText(2, 'msg_cut', 'Once '),
      ],
      nextAnswer,
    );
    const store = new InMemoryContextStore();
    const turn = await startTurn(store, user('search'));
    await readUntil(turn.stream, isText);

    turn.stop();
    await assert.rejects(Array.fromAsync(turn.stream), { name: 'AbortError' });
    const { parts } = await storedReply(store);
    await completeTurn(store, user('go on'));

    assert.deepStrictEqual(
      parts.filter(isToolUIPart).map(({ toolCallId }) => toolCallId),
      ['ws_finished', 'call_1'],
    );
    assert.deepStrictEqual(api.bodies[2], {
      ...api.bodies[0],
      input: [
        ...api.bodies[0].input,
        { type: 'item_reference', id: 'ws_finished' },
        functionCallInput('call_1', 'lookup'),
        functionOutput('call_1', 'found'),
        { role: 'assistant', content: 'Once ' },
        userInput('go on'),
      ],
    });
  });

  it('sends a call whose arguments a dropped connection cut as failed, without the reasoning before it', async () => {
    const [callAdded] = functionCall(1, 'call_1', 'lookup');
    const cutStep = [
      created,
      ...reasoningItem(0, 'rs_cut'),
      callAdded,
      {
        type: 'response.function_call_arguments.delta',
        item_id: 'fc_call_1',
        output_index: 1,
        delta: '{',
      },
    ];
    await using api = interceptOpenAI(cutStep, nextAnswer);
    const store = new InMemoryContextStore();
    const turn = await startTurn(store, user('look it up'));
    await readUntil(turn.stream, (chunk) => chunk.type === 'tool-input-delta');

    api.connections[0].close();
    await Array.fromAsync(turn.stream);
    await completeTurn(store, user('go on'));

    assert.deepStrictEqual(api.bodies[1], {
      ...api.bodies[0],
      input: [
        ...api.bodies[0].input,
        functionCallInput('call_1', 'lookup'),
        functionOutput(
          'call_1',
          '{"error":"Tool input ended before the call was complete."}',
        ),
        userInput('go on'),
      ],
    });
  });

  void it.each(
    [
      { name: 'response.failed', failure: responseFailed },
      {
        name: 'response.failed at its token limit',
        failure: responseFailedAtTokenLimit,
      },
      { name: 'an error frame', failure: errorFrame },
    ],
    ({ name, failure }) =>
      it(`refers only to the finished step when the next step ends with ${name}`, async () => {
        await using api = interceptOpenAI(
          [
            created,
            ...reasoningItem(0, 'rs_finished'),
            ...functionCall(1, 'call_1', 'lookup'),
            completed,
          ],
          [
            created,
            ...reasoningItem(0, 'rs_cut'),
            ...openText(1, 'msg_cut', 'Once '),
            failure,
          ],
          nextAnswer,
        );
        const store = new InMemoryContextStore();
        await completeTurn(store, user('tell a story'));

        await completeTurn(store, user('go on'));

        assert.deepStrictEqual(api.bodies[2], {
          ...api.bodies[0],
          input: [
            ...api.bodies[0].input,
            { type: 'item_reference', id: 'rs_finished' },
            functionCallInput('call_1', 'lookup'),
            functionOutput('call_1', 'found'),
            { role: 'assistant', content: 'Once ' },
            userInput('go on'),
          ],
        });
      }),
  );

  it('refers to the items of a response that OpenAI ended at its token limit', async () => {
    await using api = interceptOpenAI(
      [
        created,
        ...reasoningItem(0, 'rs_finished'),
        ...openText(1, 'msg_finished', 'Once '),
        {
          type: 'response.output_item.done',
          output_index: 1,
          item: { type: 'message', id: 'msg_finished', status: 'incomplete' },
        },
        responseIncomplete,
      ],
      nextAnswer,
    );
    const store = new InMemoryContextStore();
    await completeTurn(store, user('tell a story'));

    await completeTurn(store, user('go on'));

    assert.deepStrictEqual(api.bodies[1], {
      ...api.bodies[0],
      input: [
        ...api.bodies[0].input,
        { type: 'item_reference', id: 'rs_finished' },
        { type: 'item_reference', id: 'msg_finished' },
        userInput('go on'),
      ],
    });
  });

  it('sends a complete call as aborted when response.failed at its token limit kept the tool from running', async () => {
    await using api = interceptOpenAI(
      [
        created,
        ...reasoningItem(0, 'rs_cut'),
        ...functionCall(1, 'call_1', 'lookup'),
        responseFailedAtTokenLimit,
      ],
      nextAnswer,
    );
    const store = new InMemoryContextStore();
    await completeTurn(store, user('look it up'));

    await completeTurn(store, user('go on'));

    assert.deepStrictEqual(api.bodies[1], {
      ...api.bodies[0],
      input: [
        ...api.bodies[0].input,
        functionCallInput('call_1', 'lookup'),
        functionOutput('call_1', '{"error":"aborted"}'),
        userInput('go on'),
      ],
    });
  });

  it('refers only to the finished step when the step before it failed and the turn went on', async () => {
    await using api = interceptOpenAI(
      [
        created,
        ...reasoningItem(0, 'rs_cut'),
        ...functionCall(1, 'call_1', 'erase'),
        errorFrame,
      ],
      [
        created,
        ...reasoningItem(0, 'rs_finished'),
        ...openText(1, 'msg_finished', 'Refused '),
        completed,
      ],
      nextAnswer,
    );
    const store = new InMemoryContextStore();
    await completeTurn(store, user('erase it'));

    await completeTurn(store, user('go on'));

    assert.deepStrictEqual(api.bodies[2], {
      ...api.bodies[0],
      input: [
        ...api.bodies[0].input,
        functionCallInput('call_1', 'erase'),
        functionOutput('call_1', '{"error":"Tool call execution denied."}'),
        { type: 'item_reference', id: 'rs_finished' },
        { type: 'item_reference', id: 'msg_finished' },
        userInput('go on'),
      ],
    });
  });

  void it.each(
    [
      {
        name: 'a dropped connection',
        end: (body: ReadableStreamDefaultController<Uint8Array>) => {
          body.close();
        },
      },
      {
        name: 'a provider error',
        end: (body: ReadableStreamDefaultController<Uint8Array>) => {
          body.enqueue(
            new TextEncoder().encode(`data: ${JSON.stringify(errorFrame)}\n\n`),
          );
          body.close();
        },
      },
    ],
    ({ name, end }) =>
      it(`holds no item reference when the consumer cancels right after the end of a step that ${name} cut`, async () => {
        await using api = interceptOpenAI(
          [
            created,
            ...reasoningItem(0, 'rs_cut'),
            ...openText(1, 'msg_cut', 'Once '),
          ],
          nextAnswer,
        );
        const store = new InMemoryContextStore();
        const { stream } = await startTurn(store, user('tell a story'));
        await readUntil(stream, isText);
        end(api.connections[0]);
        await readUntil(stream, (chunk) => chunk.type === 'finish-step');

        await stream.cancel();
        await completeTurn(store, user('go on'));

        assert.deepStrictEqual(api.bodies[1], {
          ...api.bodies[0],
          input: [
            ...api.bodies[0].input,
            { role: 'assistant', content: 'Once ' },
            userInput('go on'),
          ],
        });
      }),
  );

  it('refers to the finished step when a slow consumer cancels after it and the next step is already cut', async () => {
    await using api = interceptOpenAI(
      [
        created,
        ...reasoningItem(0, 'rs_finished'),
        ...functionCall(1, 'call_1', 'lookup'),
        completed,
      ],
      [
        created,
        ...reasoningItem(0, 'rs_cut'),
        ...openText(1, 'msg_cut', 'Once '),
        errorFrame,
      ],
      nextAnswer,
    );
    const store = new InMemoryContextStore();
    const context = openChat(store);
    await context.continue(user('tell a story'));
    const nextStepCut = new Latch();
    const stream = await chat(
      agent({
        name: 'assistant',
        context,
        sandbox,
        tools,
        model: openai('gpt-6.1-sol'),
      }),
      {
        messageMetadata: ({ part }) => {
          if (part.type === 'finish-step' && part.finishReason === 'error') {
            nextStepCut.open();
          }
          return undefined;
        },
      },
    );
    await nextStepCut.wait();
    await readUntil(stream, (chunk) => chunk.type === 'finish-step');

    await stream.cancel();
    await completeTurn(store, user('go on'));

    assert.deepStrictEqual(api.bodies[2].input, [
      ...api.bodies[0].input,
      { type: 'item_reference', id: 'rs_finished' },
      functionCallInput('call_1', 'lookup'),
      functionOutput('call_1', 'found'),
      userInput('go on'),
    ]);
  });

  void it.each(
    [
      {
        name: 'a dropped connection',
        end: (body: ReadableStreamDefaultController<Uint8Array>) => {
          body.close();
        },
      },
      {
        name: 'a provider error',
        end: (body: ReadableStreamDefaultController<Uint8Array>) => {
          body.enqueue(
            new TextEncoder().encode(`data: ${JSON.stringify(errorFrame)}\n\n`),
          );
          body.close();
        },
      },
    ],
    ({ name, end }) =>
      it(`stores and sends a complete call as aborted when ${name} kept the tool from running`, async () => {
        await using api = interceptOpenAI(
          [
            created,
            ...reasoningItem(0, 'rs_cut'),
            ...functionCall(1, 'call_1', 'lookup'),
          ],
          nextAnswer,
        );
        const store = new InMemoryContextStore();
        const { stream } = await startTurn(store, user('look it up'));
        await readUntil(
          stream,
          (chunk) => chunk.type === 'tool-input-available',
        );

        end(api.connections[0]);
        await Array.fromAsync(stream);
        const { parts } = await storedReply(store);
        await completeTurn(store, user('go on'));

        assert.deepStrictEqual(parts, [
          { type: 'step-start' },
          {
            type: 'reasoning',
            id: 'rs_cut:0',
            text: 'Thinking. ',
            state: 'done',
            providerMetadata: { openai: { reasoningEncryptedContent: null } },
          },
          {
            type: 'tool-lookup',
            toolCallId: 'call_1',
            state: 'output-error',
            input: {},
            errorText: 'aborted',
            callProviderMetadata: { openai: {} },
          },
        ]);
        assert.deepStrictEqual(api.bodies[1], {
          ...api.bodies[0],
          input: [
            ...api.bodies[0].input,
            functionCallInput('call_1', 'lookup'),
            functionOutput('call_1', '{"error":"aborted"}'),
            userInput('go on'),
          ],
        });
      }),
  );

  it('sends an automatically approved call as aborted when a dropped connection kept the tool from running', async () => {
    await using api = interceptOpenAI(
      [
        created,
        ...reasoningItem(0, 'rs_cut'),
        ...functionCall(1, 'call_1', 'audit'),
      ],
      nextAnswer,
    );
    const store = new InMemoryContextStore();
    const { stream } = await startTurn(store, user('audit it'));
    await readUntil(stream, (chunk) => chunk.type === 'tool-approval-response');

    api.connections[0].close();
    await Array.fromAsync(stream);
    await completeTurn(store, user('go on'));

    assert.deepStrictEqual(api.bodies[1], {
      ...api.bodies[0],
      input: [
        ...api.bodies[0].input,
        functionCallInput('call_1', 'audit'),
        functionOutput('call_1', '{"error":"aborted"}'),
        userInput('go on'),
      ],
    });
  });

  it('leaves the calls that a person or the client still answers waiting when a dropped connection cuts their step', async () => {
    await using api = interceptOpenAI(
      [
        created,
        ...functionCall(0, 'call_run', 'lookup'),
        ...functionCall(1, 'call_approve', 'publish'),
        ...functionCall(2, 'call_client', 'pick_file'),
      ],
      nextAnswer,
    );
    const store = new InMemoryContextStore();
    const { stream } = await startTurn(store, user('publish my file'));
    await readUntil(
      stream,
      (chunk) =>
        chunk.type === 'tool-input-available' && chunk.toolName === 'pick_file',
    );

    api.connections[0].close();
    await Array.fromAsync(stream);
    const reply = await storedReply(store);
    await completeTurn(
      store,
      assistant({
        ...reply,
        parts: reply.parts.map((part) => {
          if (!isToolUIPart(part)) return part;
          if (part.state === 'approval-requested') {
            return {
              ...part,
              state: 'approval-responded',
              approval: { id: part.approval.id, approved: true },
            };
          }
          if (part.state === 'input-available') {
            return { ...part, state: 'output-available', output: 'notes.md' };
          }
          return part;
        }),
      }),
    );

    assert.deepStrictEqual(
      reply.parts
        .filter(isToolUIPart)
        .map(({ toolCallId, state }) => [toolCallId, state]),
      [
        ['call_run', 'output-error'],
        ['call_approve', 'approval-requested'],
        ['call_client', 'input-available'],
      ],
    );
    assert.deepStrictEqual(api.bodies[1], {
      ...api.bodies[0],
      input: [
        ...api.bodies[0].input,
        functionCallInput('call_run', 'lookup'),
        functionCallInput('call_approve', 'publish'),
        functionCallInput('call_client', 'pick_file'),
        functionOutput('call_run', '{"error":"aborted"}'),
        functionOutput('call_client', 'notes.md'),
        functionOutput('call_approve', 'published'),
      ],
    });
  });
});
