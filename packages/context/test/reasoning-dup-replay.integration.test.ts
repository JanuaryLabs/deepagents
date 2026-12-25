import { createOpenAI } from '@ai-sdk/openai';
import {
  type UIMessage,
  convertToModelMessages,
  readUIMessageStream,
  stepCountIs,
  streamText,
  toUIMessageStream,
  tool,
} from 'ai';
import assert from 'node:assert';
import { describe, it } from 'node:test';
import { z } from 'zod';

import {
  ContextEngine,
  type ContextStore,
  InMemoryContextStore,
  XmlRenderer,
  agent,
  assistant,
  user,
} from '@deepagents/context';

import { buildSandbox } from '../src/testing/build-sandbox.fixture.ts';

/** The input items of a Responses API request; the other fields stay as sent. */
const responsesRequest = z.looseObject({
  input: z.array(
    z.looseObject({ type: z.string().optional(), id: z.string().optional() }),
  ),
});

function newRequest(store: ContextStore) {
  return new ContextEngine({
    store,
    chatId: 'reasoning-dup',
    userId: 'test-user',
  });
}

const REUSED_ITEM_ID = 'rs_reused_across_a_client_tool_round_trip';

// Mirrors the real production shape (Limerence/Thea chat c329399c, openai:gpt-5.5):
// one OpenAI reasoning item spans a client-tool round-trip, so the streamed
// assistant message holds two reasoning parts that share the same openai.itemId,
// one per step. assistant() keeps both parts in the first step before it is stored.
function turnSpanningToolRoundTrip(id: string): UIMessage {
  return {
    id,
    role: 'assistant',
    parts: [
      { type: 'step-start' },
      {
        type: 'reasoning',
        text: '',
        state: 'done',
        providerMetadata: {
          openai: { itemId: REUSED_ITEM_ID, reasoningEncryptedContent: null },
        },
      },
      {
        type: 'tool-readFile',
        toolCallId: 'call_readfile',
        state: 'output-available',
        input: { path: 'notes.txt' },
        output: 'file contents',
      },
      { type: 'step-start' },
      {
        type: 'reasoning',
        text: '',
        state: 'done',
        providerMetadata: {
          openai: { itemId: REUSED_ITEM_ID, reasoningEncryptedContent: null },
        },
      },
      { type: 'text', text: 'Here is the answer.' },
    ],
  };
}

describe('reasoning that spans a client-tool round-trip', () => {
  it('is normalised before storage so replay never sends a duplicate item id', async () => {
    const store = new InMemoryContextStore();

    const writer = newRequest(store);
    const assistantId = await writer.continue(
      user({
        id: 'u1',
        role: 'user',
        parts: [{ type: 'text', text: 'read notes.txt' }],
      }),
    );
    await writer.continue(assistant(turnSpanningToolRoundTrip(assistantId)));

    // A later turn replays the persisted history from the store.
    const reader = newRequest(store);
    const { messages } = await reader.resolve({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });

    const requests: Array<z.infer<typeof responsesRequest>> = [];
    await streamText({
      model: createOpenAI({
        apiKey: 'fixture',
        fetch: async (url, init) => {
          requests.push(
            responsesRequest.parse(await new Request(url, init).json()),
          );
          return new Response(
            [
              {
                type: 'response.created',
                response: { id: 'resp_1', created_at: 0, model: 'gpt-6.1-sol' },
              },
              {
                type: 'response.completed',
                response: { usage: { input_tokens: 1, output_tokens: 1 } },
              },
            ]
              .map((event) => `data: ${JSON.stringify(event)}\n\n`)
              .join(''),
            { headers: { 'content-type': 'text/event-stream' } },
          );
        },
      }).responses('gpt-6.1-sol'),
      messages: await convertToModelMessages(messages, {
        ignoreIncompleteToolCalls: true,
      }),
    }).consumeStream();

    assert.deepStrictEqual(
      requests[0]?.input.filter((item) => item.id === REUSED_ITEM_ID),
      [{ type: 'item_reference', id: REUSED_ITEM_ID }],
      'the reasoning item is sent exactly once; OpenAI rejects a duplicate with 400',
    );
  });
});

describe('an OpenAI reasoning item streamed with store: false', () => {
  it('keeps every summary and its encrypted reasoning through storage, and replays them as one item', async () => {
    const reasoningId = 'rs_two_summaries';
    const events = [
      {
        type: 'response.created',
        response: { id: 'resp_1', created_at: 0, model: 'gpt-6.1-sol' },
      },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'reasoning', id: reasoningId, encrypted_content: null },
      },
      ...['First summary.', 'Second summary.'].flatMap((delta, index) => [
        {
          type: 'response.reasoning_summary_part.added',
          item_id: reasoningId,
          output_index: 0,
          summary_index: index,
        },
        {
          type: 'response.reasoning_summary_text.delta',
          item_id: reasoningId,
          output_index: 0,
          summary_index: index,
          delta,
        },
        {
          type: 'response.reasoning_summary_part.done',
          item_id: reasoningId,
          output_index: 0,
          summary_index: index,
        },
      ]),
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: {
          type: 'reasoning',
          id: reasoningId,
          encrypted_content: 'encrypted-reasoning',
        },
      },
      {
        type: 'response.output_item.added',
        output_index: 1,
        item: { type: 'message', id: 'msg_1' },
      },
      {
        type: 'response.output_text.delta',
        item_id: 'msg_1',
        output_index: 1,
        delta: 'Answer.',
      },
      {
        type: 'response.output_item.done',
        output_index: 1,
        item: { type: 'message', id: 'msg_1' },
      },
      {
        type: 'response.completed',
        response: { usage: { input_tokens: 1, output_tokens: 1 } },
      },
    ];
    const requests: Array<z.infer<typeof responsesRequest>> = [];
    const model = createOpenAI({
      apiKey: 'fixture',
      fetch: async (url, init) => {
        requests.push(
          responsesRequest.parse(await new Request(url, init).json()),
        );
        return new Response(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    }).responses('gpt-6.1-sol');
    const providerOptions = {
      openai: { store: false, include: ['reasoning.encrypted_content'] },
    };
    let streamed: UIMessage | undefined;
    for await (const message of readUIMessageStream({
      stream: toUIMessageStream({
        stream: streamText({ model, prompt: 'think twice', providerOptions })
          .stream,
      }),
    })) {
      streamed = message;
    }
    assert.ok(streamed);
    const store = new InMemoryContextStore();
    const writer = newRequest(store);
    const assistantId = await writer.continue(
      user({
        id: 'u1',
        role: 'user',
        parts: [{ type: 'text', text: 'think twice' }],
      }),
    );

    await writer.continue(assistant({ ...streamed, id: assistantId }));
    const { messages } = await newRequest(store).resolve({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });
    requests.length = 0;
    await streamText({
      model,
      messages: await convertToModelMessages(messages),
      providerOptions,
    }).consumeStream();

    assert.deepStrictEqual(
      requests[0]?.input.filter((item) => item.type === 'reasoning'),
      [
        {
          type: 'reasoning',
          id: reasoningId,
          encrypted_content: 'encrypted-reasoning',
          summary: [
            { type: 'summary_text', text: 'First summary.' },
            { type: 'summary_text', text: 'Second summary.' },
          ],
        },
      ],
    );
  });
});

describe('an OpenAI reasoning item streamed with store: false across a tool round-trip', () => {
  it('keeps the summary and encrypted reasoning of its later step, and replays it as one item', async () => {
    const reasoningId = 'rs_spans_a_tool_call';
    const reasoningItem = (
      summaryIndex: number,
      text: string,
      encrypted: string | null,
    ) => [
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'reasoning', id: reasoningId, encrypted_content: null },
      },
      {
        type: 'response.reasoning_summary_part.added',
        item_id: reasoningId,
        output_index: 0,
        summary_index: summaryIndex,
      },
      {
        type: 'response.reasoning_summary_text.delta',
        item_id: reasoningId,
        output_index: 0,
        summary_index: summaryIndex,
        delta: text,
      },
      {
        type: 'response.reasoning_summary_part.done',
        item_id: reasoningId,
        output_index: 0,
        summary_index: summaryIndex,
      },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: {
          type: 'reasoning',
          id: reasoningId,
          encrypted_content: encrypted,
        },
      },
    ];
    const lookupCall = {
      type: 'function_call',
      id: 'fc_1',
      call_id: 'call_lookup',
      name: 'lookup',
      arguments: '{}',
    };
    const created = {
      type: 'response.created',
      response: { id: 'resp_1', created_at: 0, model: 'gpt-6.1-sol' },
    };
    const completed = {
      type: 'response.completed',
      response: { usage: { input_tokens: 1, output_tokens: 1 } },
    };
    const steps = [
      [
        created,
        ...reasoningItem(0, 'Before the tool.', null),
        {
          type: 'response.output_item.added',
          output_index: 1,
          item: { ...lookupCall, status: 'in_progress' },
        },
        {
          type: 'response.output_item.done',
          output_index: 1,
          item: { ...lookupCall, status: 'completed' },
        },
        completed,
      ],
      [
        created,
        ...reasoningItem(1, 'After the tool.', 'encrypted-reasoning'),
        {
          type: 'response.output_item.added',
          output_index: 1,
          item: { type: 'message', id: 'msg_1' },
        },
        {
          type: 'response.output_text.delta',
          item_id: 'msg_1',
          output_index: 1,
          delta: 'Answer.',
        },
        {
          type: 'response.output_item.done',
          output_index: 1,
          item: { type: 'message', id: 'msg_1' },
        },
        completed,
      ],
    ];
    const requests: Array<z.infer<typeof responsesRequest>> = [];
    const model = createOpenAI({
      apiKey: 'fixture',
      fetch: async (url, init) => {
        requests.push(
          responsesRequest.parse(await new Request(url, init).json()),
        );
        const events = steps[requests.length - 1] ?? [created, completed];
        return new Response(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    }).responses('gpt-6.1-sol');
    const providerOptions = {
      openai: { store: false, include: ['reasoning.encrypted_content'] },
    };
    let streamed: UIMessage | undefined;
    const tools = {
      lookup: tool({
        inputSchema: z.object({}),
        execute: async () => 'found',
      }),
    };
    for await (const message of readUIMessageStream({
      stream: toUIMessageStream({
        stream: streamText({
          model,
          prompt: 'look it up',
          tools,
          stopWhen: stepCountIs(2),
          providerOptions,
        }).stream,
        tools,
      }),
    })) {
      streamed = message;
    }
    assert.ok(streamed);
    const store = new InMemoryContextStore();
    const writer = newRequest(store);
    const assistantId = await writer.continue(
      user({
        id: 'u1',
        role: 'user',
        parts: [{ type: 'text', text: 'look it up' }],
      }),
    );

    await writer.continue(assistant({ ...streamed, id: assistantId }));
    const { messages } = await newRequest(store).resolve({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });
    requests.length = 0;
    await streamText({
      model,
      messages: await convertToModelMessages(messages),
      providerOptions,
    }).consumeStream();

    assert.deepStrictEqual(
      requests[0]?.input.filter((item) => item.type === 'reasoning'),
      [
        {
          type: 'reasoning',
          id: reasoningId,
          encrypted_content: 'encrypted-reasoning',
          summary: [
            { type: 'summary_text', text: 'Before the tool.' },
            { type: 'summary_text', text: 'After the tool.' },
          ],
        },
      ],
    );
  });
});

// The April canary (agent-backlog #568): the same reasoning item id was stored
// in two different assistant messages, and the Responses API answered the next
// request with 400 "Duplicate item found with id rs_...".
function assistantTurnWithReasoning(
  id: string,
  summary: string,
  encrypted: string,
): UIMessage {
  return {
    id,
    role: 'assistant',
    parts: [
      { type: 'step-start' },
      {
        type: 'reasoning',
        text: summary,
        state: 'done',
        providerMetadata: {
          openai: {
            itemId: 'rs_stored_in_two_messages',
            reasoningEncryptedContent: encrypted,
          },
        },
      },
      { type: 'text', text: `${id} answer.` },
    ],
  };
}

/** The input of the request that replays the stored chat. */
async function replayedInput(providerOptions?: {
  openai: { store: boolean; include: string[] };
}) {
  const engine = new ContextEngine({
    store: new InMemoryContextStore(),
    chatId: 'reasoning-dup-across-messages',
    userId: 'test-user',
  });
  engine.set(user('first question'));
  engine.set(assistant(assistantTurnWithReasoning('a1', 'First.', 'enc-1')));
  engine.set(user('second question'));
  engine.set(assistant(assistantTurnWithReasoning('a2', 'Second.', 'enc-2')));
  engine.set(user('third question'));

  const requests: Array<z.infer<typeof responsesRequest>> = [];
  const sut = agent({
    name: 'reasoning-replay',
    sandbox: await buildSandbox(),
    context: engine,
    providerOptions,
    model: createOpenAI({
      apiKey: 'fixture',
      fetch: async (url, init) => {
        requests.push(
          responsesRequest.parse(await new Request(url, init).json()),
        );
        return Response.json({
          id: 'resp_1',
          created_at: 0,
          model: 'gpt-6.1-sol',
          output: [
            {
              type: 'message',
              id: 'msg_1',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'ok', annotations: [] }],
            },
          ],
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      },
    }).responses('gpt-6.1-sol'),
  });
  await sut.generate();
  return requests[0]?.input ?? [];
}

describe('one OpenAI reasoning item stored in two assistant messages', () => {
  it('is referenced once in the next request', async () => {
    const input = await replayedInput();

    assert.deepStrictEqual(
      input.filter((item) => item.id === 'rs_stored_in_two_messages'),
      [{ type: 'item_reference', id: 'rs_stored_in_two_messages' }],
    );
  });

  it('is sent once with store: false, carrying both summaries and the later encrypted reasoning', async () => {
    const input = await replayedInput({
      openai: { store: false, include: ['reasoning.encrypted_content'] },
    });

    assert.deepStrictEqual(
      input.filter((item) => item.type === 'reasoning'),
      [
        {
          type: 'reasoning',
          id: 'rs_stored_in_two_messages',
          encrypted_content: 'enc-2',
          summary: [
            { type: 'summary_text', text: 'First.' },
            { type: 'summary_text', text: 'Second.' },
          ],
        },
      ],
    );
  });
});
