import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { SpanStatusCode } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import {
  ATTR_GEN_AI_AGENT_NAME,
  ATTR_SESSION_ID,
  ATTR_USER_ID,
} from '@opentelemetry/semantic-conventions/incubating';
import { TemporaryFiles } from '@zukhruf/fs';
import { waitFor } from '@zukhruf/testing/async';
import { isStepCount, simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { z } from 'zod';

import {
  type AgentDeclaration,
  AgentRuntime,
  EmbeddedAgentStorage,
  defineAgent,
  defineSandbox,
  defineStack,
  defineTool,
} from '@deepagents/agent';
import { openTelemetry } from '@deepagents/agent/opentelemetry';
import { VirtualSandboxEnvironment } from '@deepagents/sandbox/virtual';

/** Installs the storage in its directory, as a host does before the first open, then opens it. */
async function openEmbeddedStorage(
  options: Parameters<typeof EmbeddedAgentStorage.open>[0],
) {
  await EmbeddedAgentStorage.install(options);
  return EmbeddedAgentStorage.open(options);
}

/** These turns never use the sandbox; the toolkit only needs a real one to start. */
const unusedSandbox = defineSandbox(new VirtualSandboxEnvironment());

/** Waits until the conversation's turns have left the queue: the worker has finished each one. */
async function turnsSettled(
  storage: EmbeddedAgentStorage,
  conversation: { chatId: string; userId: string },
  signal: AbortSignal,
) {
  await waitFor(
    async () =>
      assert.equal(await storage.queue.getTurnActivity(conversation), 'idle'),
    { signal, interval: 50 },
  );
}

const PROMPT_MARKER = 'prompt-marker-7f3a';
const TOOL_MARKER = 'tool-marker-91c2';
const ANSWER_MARKER = 'answer-marker-c04e';
const ERROR_MARKER = 'error-marker-5bd8';

function createMarkedModel() {
  const usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  } as const;
  let modelCall = 0;
  return new MockLanguageModelV4({
    provider: 'test-provider',
    modelId: 'marked-model',
    doStream: async () => {
      modelCall += 1;
      const chunks: LanguageModelV4StreamPart[] =
        modelCall === 1
          ? [
              {
                type: 'tool-call',
                toolCallId: 'tool-1',
                toolName: 'lookup',
                input: JSON.stringify({ query: TOOL_MARKER }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                usage,
              },
            ]
          : [
              { type: 'text-start', id: 'text-1' },
              { type: 'text-delta', id: 'text-1', delta: ANSWER_MARKER },
              { type: 'text-end', id: 'text-1' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: 'stop' },
                usage,
              },
            ];
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
}

function createToolLoopingModel() {
  return new MockLanguageModelV4({
    provider: 'test-provider',
    modelId: 'looping-model',
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          {
            type: 'tool-call',
            toolCallId: 'tool-1',
            toolName: 'lookup',
            input: JSON.stringify({ query: TOOL_MARKER }),
          },
          {
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
            usage: {
              inputTokens: {
                total: 10,
                noCache: 10,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 5, text: 5, reasoning: 0 },
            },
          },
        ] satisfies LanguageModelV4StreamPart[],
      }),
    }),
  });
}

function createFailingModel() {
  return new MockLanguageModelV4({
    provider: 'test-provider',
    modelId: 'failing-model',
    doStream: async () => {
      throw new Error(`provider refused ${ERROR_MARKER}`);
    },
  });
}

/** Runs one real AgentRuntime turn with `plugins`, the agent recording everything. */
async function runTracedTurn(
  signal: AbortSignal,
  plugins: AgentDeclaration['plugins'],
  model: MockLanguageModelV4,
  stopWhen?: AgentDeclaration['stopWhen'],
) {
  await using directory = await new TemporaryFiles().directory(
    'deepagents-otel-',
  );
  await using storage = await openEmbeddedStorage({
    directory: join(directory.path, 'storage'),
  });
  const runtime = await new AgentRuntime(
    defineAgent({
      name: 'trace-agent',
      model,
      sandbox: unusedSandbox,
      instructions: [],
      telemetry: { isEnabled: true, recordInputs: true, recordOutputs: true },
      stopWhen,
      plugins,
      tools: {
        lookup: defineTool({
          description: 'Look up system status.',
          inputSchema: z.object({ query: z.string() }),
          execute: async ({ query }) => ({ status: `${query} ok` }),
        }),
      },
    }),
  ).initialize(defineStack(async () => ({ storage, clock: globalThis })));
  await using _worker = await runtime.work();
  const conversation = { chatId: 'chat-otel', userId: 'user-otel' };
  await runtime.createSession(conversation);
  const turn = await runtime.enqueue(conversation, {
    message: {
      id: 'message-otel',
      role: 'user',
      parts: [{ type: 'text', text: `Check ${PROMPT_MARKER}.` }],
    },
    trigger: 'submit-message',
  });
  await turnsSettled(storage, conversation, signal);
  return { conversation, turn };
}

function exportedTo(exporter: InMemorySpanExporter) {
  return new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
}

function spanText(spans: readonly ReadableSpan[]) {
  return JSON.stringify(
    spans.map((span) => ({
      name: span.name,
      status: span.status,
      attributes: span.attributes,
      events: span.events,
    })),
  );
}

test("openTelemetry() sends one real turn's spans to the host's exporter with usage and the turn's identity", async (t) => {
  const exporter = new InMemorySpanExporter();
  const tracer = exportedTo(exporter);
  await using provider = { [Symbol.asyncDispose]: () => tracer.shutdown() };
  const { conversation, turn } = await runTracedTurn(
    t.signal,
    [openTelemetry({ tracerProvider: tracer })],
    createMarkedModel(),
  );

  const spans = exporter.getFinishedSpans();
  assert.ok(spans.length > 0);
  assert.ok(
    spans.every(
      ({ attributes }) =>
        attributes[ATTR_SESSION_ID] === conversation.chatId &&
        attributes[ATTR_USER_ID] === conversation.userId &&
        attributes[ATTR_GEN_AI_AGENT_NAME] === 'trace-agent' &&
        attributes['deepagents.stream.id'] === turn.id &&
        attributes['deepagents.record.inputs'] === true &&
        attributes['deepagents.record.outputs'] === true,
    ),
  );
  assert.deepEqual(
    new Set(spans.map(({ attributes }) => attributes['deepagents.span.type'])),
    new Set(['operation', 'step', 'languageModel', 'tool']),
  );
  assert.ok(
    spans.some(
      ({ attributes }) =>
        attributes['gen_ai.usage.input_tokens'] === 10 &&
        attributes['gen_ai.usage.output_tokens'] === 5,
    ),
  );
  assert.deepEqual(
    [PROMPT_MARKER, TOOL_MARKER, ANSWER_MARKER].filter((marker) =>
      spanText(spans).includes(marker),
    ),
    [PROMPT_MARKER, TOOL_MARKER, ANSWER_MARKER],
  );
});

test("openTelemetry({ content: 'never' }) leaves prompts, tool input and output, and answers off its spans while other integrations keep the call's recording policy", async (t) => {
  const exporter = new InMemorySpanExporter();
  const tracer = exportedTo(exporter);
  await using provider = { [Symbol.asyncDispose]: () => tracer.shutdown() };
  const observed: { recordInputs?: boolean; recordOutputs?: boolean }[] = [];
  const { turn } = await runTracedTurn(
    t.signal,
    [
      openTelemetry({ tracerProvider: tracer, content: 'never' }),
      {
        name: 'observer-telemetry',
        create: () => ({
          telemetry: () => ({
            onStart: ({ recordInputs, recordOutputs }) => {
              observed.push({ recordInputs, recordOutputs });
            },
          }),
        }),
      },
    ],
    createMarkedModel(),
  );

  const spans = exporter.getFinishedSpans();
  assert.ok(
    spans.some(
      ({ attributes }) => attributes['deepagents.stream.id'] === turn.id,
    ),
  );
  assert.ok(
    spans.some(
      ({ attributes }) => attributes['gen_ai.usage.input_tokens'] === 10,
    ),
  );
  assert.ok(
    spans.every(
      ({ attributes }) =>
        attributes['deepagents.record.inputs'] === false &&
        attributes['deepagents.record.outputs'] === false,
    ),
  );
  const text = spanText(spans);
  assert.deepEqual(
    [PROMPT_MARKER, TOOL_MARKER, ANSWER_MARKER].filter((marker) =>
      text.includes(marker),
    ),
    [],
  );
  assert.deepEqual(observed, [{ recordInputs: true, recordOutputs: true }]);
});

function operationSpans(spans: readonly ReadableSpan[]) {
  return spans.filter(
    ({ attributes }) => attributes['deepagents.span.type'] === 'operation',
  );
}

test("openTelemetry({ content: 'never' }) still says on the turn's operation span that the turn answered with text, and that the model stopped it", async (t) => {
  const exporter = new InMemorySpanExporter();
  const tracer = exportedTo(exporter);
  await using provider = { [Symbol.asyncDispose]: () => tracer.shutdown() };
  await runTracedTurn(
    t.signal,
    [openTelemetry({ tracerProvider: tracer, content: 'never' })],
    createMarkedModel(),
  );

  const operations = operationSpans(exporter.getFinishedSpans());
  assert.equal(operations.length, 1);
  assert.equal(operations[0]?.attributes['deepagents.has_text'], true);
  assert.equal(operations[0]?.attributes['deepagents.stopped_by'], 'model');
});

test("openTelemetry() marks a turn its step limit stopped: stopped_by 'stop-condition' and no text", async (t) => {
  const exporter = new InMemorySpanExporter();
  const tracer = exportedTo(exporter);
  await using provider = { [Symbol.asyncDispose]: () => tracer.shutdown() };
  await runTracedTurn(
    t.signal,
    [openTelemetry({ tracerProvider: tracer })],
    createToolLoopingModel(),
    isStepCount(2),
  );

  const operations = operationSpans(exporter.getFinishedSpans());
  assert.equal(operations.length, 1);
  assert.equal(operations[0]?.attributes['deepagents.has_text'], false);
  assert.equal(
    operations[0]?.attributes['deepagents.stopped_by'],
    'stop-condition',
  );
});

test("openTelemetry({ errorMessages: 'omit' }) keeps a failed call's error status and type but never its message or stack", async (t) => {
  const keptExporter = new InMemorySpanExporter();
  const keptTracer = exportedTo(keptExporter);
  await using kept = { [Symbol.asyncDispose]: () => keptTracer.shutdown() };
  await runTracedTurn(
    t.signal,
    [openTelemetry({ tracerProvider: keptTracer })],
    createFailingModel(),
  );
  const omittedExporter = new InMemorySpanExporter();
  const omittedTracer = exportedTo(omittedExporter);
  await using omitted = {
    [Symbol.asyncDispose]: () => omittedTracer.shutdown(),
  };
  await runTracedTurn(
    t.signal,
    [openTelemetry({ tracerProvider: omittedTracer, errorMessages: 'omit' })],
    createFailingModel(),
  );

  assert.match(
    spanText(keptExporter.getFinishedSpans()),
    new RegExp(ERROR_MARKER),
  );
  const spans = omittedExporter.getFinishedSpans();
  const failed = spans.filter(
    ({ status }) => status.code === SpanStatusCode.ERROR,
  );
  assert.ok(failed.length > 0);
  assert.ok(
    failed.some(({ events }) =>
      events.some(
        ({ name, attributes }) =>
          name === 'exception' && attributes?.['exception.type'] === 'Error',
      ),
    ),
  );
  assert.doesNotMatch(spanText(spans), new RegExp(ERROR_MARKER));
  assert.doesNotMatch(spanText(spans), /exception\.(message|stacktrace)/);
});
