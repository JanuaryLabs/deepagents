import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { createClock } from '@sinonjs/fake-timers';
import { Latch, untilAborted } from '@zukhruf/async';
import { describe, it } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';
import { Msw } from '@zukhruf/testing/msw';
import { type Telemetry, isStepCount, simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { HttpResponse, http } from 'msw';
import assert from 'node:assert';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { type TestContext, getTestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';

import { isRecord } from '@deepagents/context';
import {
  BatchTraceProcessor,
  OpenAIExportError,
  OpenAITracesExporter,
  type SpanData,
  type TraceItem,
  type TracingExporter,
  createOpenAITracesIntegration,
} from '@deepagents/context/tracing';

/**
 * The body OpenAITracesExporter POSTs to /v1/traces/ingest:
 * `{ data: items.map(toWireItem) }`. Objects stay loose so assertions see every
 * key the exporter wrote, and span input/output stay `unknown` so
 * assertWireSchema, not the parse, reports their wire shapes.
 */
const wireTraceSchema = z.looseObject({
  object: z.literal('trace'),
  id: z.string(),
  workflow_name: z.string(),
  group_id: z.string().nullish(),
  metadata: z.record(z.string(), z.string()).optional(),
});

const wireSpanDataSchema = z.discriminatedUnion('type', [
  z.looseObject({
    type: z.literal('generation'),
    model: z.string().optional(),
    input: z.unknown().optional(),
    output: z.unknown().optional(),
    usage: z.record(z.string(), z.unknown()).optional(),
  }),
  z.looseObject({
    type: z.literal('function'),
    name: z.string(),
    input: z.unknown().optional(),
    output: z.unknown().optional(),
  }),
  z.looseObject({
    type: z.enum(['transcription', 'speech']),
    model: z.string().optional(),
    input: z.unknown().optional(),
    output: z.unknown().optional(),
  }),
  z.looseObject({
    type: z.enum([
      'agent',
      'handoff',
      'guardrail',
      'custom',
      'response',
      'mcp_list_tools',
      'speech_group',
    ]),
  }),
]);

const wireSpanSchema = z.looseObject({
  object: z.literal('trace.span'),
  id: z.string(),
  trace_id: z.string(),
  parent_id: z.string().nullish(),
  started_at: z.string(),
  ended_at: z.string().nullish(),
  span_data: wireSpanDataSchema,
  error: z
    .looseObject({
      message: z.string(),
      data: z.record(z.string(), z.unknown()).optional(),
    })
    .nullish(),
});

const ingestBodySchema = z.object({
  data: z.array(
    z.discriminatedUnion('object', [wireTraceSchema, wireSpanSchema]),
  ),
});

type IngestBody = z.infer<typeof ingestBodySchema>;
type WireTrace = z.infer<typeof wireTraceSchema>;
type WireSpan = z.infer<typeof wireSpanSchema>;

type TelemetryEvent<
  K extends 'onStart' | 'onStepStart' | 'onStepEnd' | 'onEnd',
> = Parameters<NonNullable<Telemetry[K]>>[0];

function captureTelemetryEvents() {
  const events: {
    starts: TelemetryEvent<'onStart'>[];
    stepStarts: TelemetryEvent<'onStepStart'>[];
    stepEnds: TelemetryEvent<'onStepEnd'>[];
    ends: TelemetryEvent<'onEnd'>[];
  } = { starts: [], stepStarts: [], stepEnds: [], ends: [] };
  const telemetry: Telemetry = {
    onStart: (event) => {
      events.starts.push(event);
    },
    onStepStart: (event) => {
      events.stepStarts.push(event);
    },
    onStepEnd: (event) => {
      events.stepEnds.push(event);
    },
    onEnd: (event) => {
      events.ends.push(event);
    },
  };

  return { events, telemetry };
}

function traceMetadataValue(trace: WireTrace, key: string): unknown {
  const value = trace.metadata?.[key];
  if (value === undefined) {
    return value;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed;
  } catch {
    return value;
  }
}

const msw = new Msw();

function captureIngestRequests() {
  const captured: IngestBody[] = [];
  const interception = msw.intercept(
    http.post(
      'https://api.openai.com/v1/traces/ingest',
      async ({ request }) => {
        captured.push(ingestBodySchema.parse(await request.json()));
        return HttpResponse.json({ ok: true });
      },
    ),
  );
  return Object.assign(captured, {
    [Symbol.asyncDispose]: () => interception.cleanup(),
  });
}

function spansOfType(body: IngestBody, type: string): WireSpan[] {
  return body.data
    .filter((item) => item.object === 'trace.span')
    .filter((span) => span.span_data.type === type);
}

type WireShape = 'array' | 'string' | 'object';

interface WireRule {
  input?: WireShape;
  output?: WireShape;
  usageKeys?: readonly string[];
}

const WIRE_RULES: Record<SpanData['type'], WireRule> = {
  agent: {},
  handoff: {},
  guardrail: {},
  custom: {},
  response: {},
  mcp_list_tools: {},
  speech_group: {},
  generation: {
    input: 'array',
    output: 'array',
    usageKeys: ['input_tokens', 'output_tokens', 'details'],
  },
  function: { input: 'string', output: 'string' },
  transcription: { input: 'string', output: 'string' },
  speech: { input: 'object', output: 'object' },
};

function matchesShape(value: unknown, shape: WireShape): boolean {
  if (shape === 'array') return Array.isArray(value);
  if (shape === 'string') return typeof value === 'string';
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertWireSchema(spans: WireSpan[]): string[] {
  const violations: string[] = [];
  for (const span of spans) {
    const type = span.span_data.type;
    const rule = WIRE_RULES[type];
    const data = span.span_data;

    if (rule.input && data.input !== undefined) {
      if (!matchesShape(data.input, rule.input)) {
        violations.push(
          `${type} span ${span.id}: input is ${typeof data.input}${
            Array.isArray(data.input) ? ' (array)' : ''
          }, expected ${rule.input}`,
        );
      }
    }
    if (rule.output && data.output !== undefined) {
      if (!matchesShape(data.output, rule.output)) {
        violations.push(
          `${type} span ${span.id}: output is ${typeof data.output}${
            Array.isArray(data.output) ? ' (array)' : ''
          }, expected ${rule.output}`,
        );
      }
    }
    if (rule.usageKeys && data.usage != null) {
      const allowed = new Set(rule.usageKeys);
      for (const key of Object.keys(data.usage)) {
        if (!allowed.has(key)) {
          violations.push(
            `${type} span ${span.id}: usage has unknown key '${key}' (OpenAI would reject it as unknown_parameter)`,
          );
        }
      }
    }
  }
  return violations;
}

function createMockModel(text = 'Hello world') {
  return new MockLanguageModelV4({
    doStream: {
      stream: simulateReadableStream({
        chunks: [
          { type: 'text-start', id: 'text-1' },
          { type: 'text-delta', id: 'text-1', delta: text },
          { type: 'text-end', id: 'text-1' },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: '' },
            usage: {
              inputTokens: {
                total: 10,
                noCache: 7,
                cacheRead: 2,
                cacheWrite: 1,
              },
              outputTokens: {
                total: 5,
                text: 4,
                reasoning: 1,
              },
            },
          },
        ],
      }),
    },
  });
}

function createTwoStepToolModel() {
  const toolCallChunks = [
    {
      type: 'tool-call',
      toolCallId: 'call_1',
      toolName: 'get_weather',
      input: JSON.stringify({ city: 'London' }),
    },
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls', raw: '' },
      usage: {
        inputTokens: {
          total: 20,
          noCache: undefined,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        outputTokens: {
          total: 8,
          text: 8,
          reasoning: undefined,
        },
      },
    },
  ] satisfies LanguageModelV4StreamPart[];
  const answerChunks = [
    { type: 'text-start', id: 'text-2' },
    { type: 'text-delta', id: 'text-2', delta: 'Weather is 15C' },
    { type: 'text-end', id: 'text-2' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: '' },
      usage: {
        inputTokens: {
          total: 12,
          noCache: undefined,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        outputTokens: {
          total: 6,
          text: 6,
          reasoning: undefined,
        },
      },
    },
  ] satisfies LanguageModelV4StreamPart[];

  return new MockLanguageModelV4({
    doStream: [
      { stream: simulateReadableStream({ chunks: toolCallChunks }) },
      { stream: simulateReadableStream({ chunks: answerChunks }) },
    ],
  });
}

// The tests of this file run at the same time (ADR 0026 of @zukhruf/nx), and
// the exporter reads Math.random, which the whole process shares. A
// t.mock.method of it reached the tests beside it: the retry tests' 0.5 gave
// the AI SDK's runs of the other tests one callId, so their traces merged and
// those tests waited for a second trace until the runner's limit (#6864).
// Math.random is replaced once here and answers the fake of the test that
// calls it (getTestContext() follows the test's async context), or the real
// one outside a test and where the test set none.
const randoms = new WeakMap<object, () => number>();
const realRandom = Math.random;
Math.random = () => {
  const t = getTestContext();
  return ((t && randoms.get(t)) ?? realRandom)();
};

function fakeRandom(t: TestContext, value: number) {
  randoms.set(t, () => value);
}

/**
 * Records the arguments of each console.error call of the test `t` until it is
 * disposed, from Node's `console.error` diagnostics channel, so no test
 * replaces the console that the tests beside it log to. The channel gives the
 * array console.error goes on to change, so each call is copied.
 */
class ConsoleErrorsRecorder implements Disposable {
  readonly calls: unknown[][] = [];
  readonly #t: TestContext;
  readonly #listener = (data: unknown) => {
    if (getTestContext() !== this.#t || !Array.isArray(data)) return;
    const args: unknown[] = data;
    this.calls.push([...args]);
  };

  constructor(t: TestContext) {
    this.#t = t;
    subscribe('console.error', this.#listener);
  }

  [Symbol.dispose](): void {
    unsubscribe('console.error', this.#listener);
  }
}

async function tracesExported(
  t: TestContext,
  captured: IngestBody[],
  count = 1,
) {
  await waitFor(
    () => {
      const traces = captured
        .flatMap((body) => body.data)
        .filter((item) => item.object === 'trace');
      assert.ok(traces.length >= count);
    },
    { signal: t.signal, interval: 5 },
  );
}

describe('OpenAI Traces Integration', () => {
  describe('createOpenAITracesIntegration', () => {
    it('produces correct trace and spans for a simple streamText call', async (t) => {
      const { streamText } = await import('ai');
      await using captured = captureIngestRequests();

      const integration = createOpenAITracesIntegration({
        clock: createClock(Date.parse('2026-07-12T10:00:00.000Z')),
        apiKey: 'test-key',
        workflowName: 'test-workflow',
        groupId: 'group-123',
        metadata: { env: 'test' },
        batch: { scheduleDelayMs: 60_000 },
      });

      const result = streamText({
        model: createMockModel(),
        prompt: 'Say hello',
        telemetry: {
          isEnabled: true,
          integrations: [integration],
        },
      });

      await Array.fromAsync(result.textStream);

      await result.finalStep;
      await tracesExported(t, captured);

      assert.strictEqual(captured.length, 1, 'should have exported once');
      const items = captured[0].data;

      const trace = items.find((item) => item.object === 'trace');
      assert.ok(trace, 'should have a trace');
      assert.strictEqual(trace.workflow_name, 'test-workflow');
      assert.strictEqual(trace.group_id, 'group-123');
      assert.ok(trace.id.startsWith('trace_'));
      assert.strictEqual(traceMetadataValue(trace, 'env'), 'test');
      assert.deepStrictEqual(traceMetadataValue(trace, 'total_usage'), {
        input_tokens: 10,
        output_tokens: 5,
        details: {
          input_token_details: {
            no_cache_tokens: 7,
            cache_read_tokens: 2,
            cache_write_tokens: 1,
          },
          output_token_details: {
            text_tokens: 4,
            reasoning_tokens: 1,
          },
        },
      });

      const spans = items.filter((item) => item.object === 'trace.span');
      assert.ok(
        spans.length >= 2,
        `expected at least 2 spans, got ${spans.length}`,
      );

      const rootSpan = spans.find((span) => span.span_data.type === 'agent');
      assert.ok(rootSpan, 'should have a root agent span');
      assert.notStrictEqual(
        rootSpan.ended_at ?? '',
        '',
        'root span should be closed',
      );
      assert.strictEqual(rootSpan.started_at, '2026-07-12T10:00:00.000Z');
      assert.strictEqual(rootSpan.ended_at, '2026-07-12T10:00:00.000Z');
      assert.strictEqual(rootSpan.parent_id, null);

      const generationSpan = spans.find(
        (span) => span.span_data.type === 'generation',
      );
      assert.ok(generationSpan, 'should have a generation span');
      assert.notStrictEqual(
        generationSpan.ended_at ?? '',
        '',
        'generation span should be closed',
      );
      assert.strictEqual(generationSpan.trace_id, trace.id);
      const genInput = generationSpan.span_data.input;
      const genOutput = generationSpan.span_data.output;
      assert.ok(
        Array.isArray(genInput),
        'generation input must be an array of message objects on the wire',
      );
      assert.ok(
        Array.isArray(genOutput),
        'generation output must be an array of message objects on the wire',
      );
    });

    it('can be reused without leaking trace state between runs', async (t) => {
      const { streamText } = await import('ai');
      await using captured = captureIngestRequests();

      const integration = createOpenAITracesIntegration({
        clock: createClock(),
        apiKey: 'test-key',
        workflowName: 'reused-workflow',
        batch: { scheduleDelayMs: 60_000 },
      });

      for (const prompt of ['First run', 'Second run']) {
        const result = streamText({
          model: createMockModel(prompt),
          prompt,
          telemetry: {
            isEnabled: true,
            integrations: [integration],
          },
        });

        await Array.fromAsync(result.textStream);

        await result.finalStep;
      }

      await tracesExported(t, captured, 2);

      assert.strictEqual(captured.length, 2);

      const firstTrace = captured[0].data.find(
        (item) => item.object === 'trace',
      );
      const secondTrace = captured[1].data.find(
        (item) => item.object === 'trace',
      );
      assert.ok(firstTrace, 'first export should have a trace');
      assert.ok(secondTrace, 'second export should have a trace');
      assert.notStrictEqual(firstTrace.id, secondTrace.id);
      assert.strictEqual(
        captured[1].data.filter((item) => item.object === 'trace').length,
        1,
        'each export should only contain its own trace',
      );
    });

    it('supports overlapping runs on the same integration instance', async (t) => {
      const { streamText } = await import('ai');
      await using captured = captureIngestRequests();

      const integration = createOpenAITracesIntegration({
        clock: createClock(),
        apiKey: 'test-key',
        workflowName: 'concurrent-workflow',
        batch: { scheduleDelayMs: 60_000 },
      });

      async function run(prompt: string) {
        const result = streamText({
          model: createMockModel(prompt),
          prompt,
          telemetry: {
            isEnabled: true,
            integrations: [integration],
          },
        });

        await Array.fromAsync(result.textStream);

        await result.finalStep;
      }

      await Promise.all([run('Run A'), run('Run B')]);
      await tracesExported(t, captured, 2);

      const allItems = captured.flatMap((body) => body.data);
      const traces = allItems.filter((item) => item.object === 'trace');
      assert.strictEqual(traces.length, 2, 'both runs should emit a trace');
      assert.strictEqual(
        new Set(traces.map((t) => t.id)).size,
        2,
        'trace IDs must be distinct across concurrent runs',
      );

      for (const trace of traces) {
        const spansForTrace = allItems
          .filter((item) => item.object === 'trace.span')
          .filter((span) => span.trace_id === trace.id);
        assert.ok(
          spansForTrace.length >= 1,
          `trace ${trace.id} should have its own spans`,
        );
      }
    });

    it('matches interleaved callbacks by event identity instead of stack order', async () => {
      const { streamText } = await import('ai');
      await using captured = captureIngestRequests();
      const integration = createOpenAITracesIntegration({
        clock: createClock(),
        apiKey: 'test-key',
        batch: { scheduleDelayMs: 60_000 },
      });

      const runA = captureTelemetryEvents();
      const resultA = streamText({
        model: createMockModel('A'),
        prompt: 'A',
        telemetry: {
          isEnabled: true,
          integrations: [runA.telemetry],
          functionId: 'A',
        },
      });
      await resultA.consumeStream();

      const runB = captureTelemetryEvents();
      const resultB = streamText({
        model: createMockModel('B'),
        prompt: 'B',
        telemetry: {
          isEnabled: true,
          integrations: [runB.telemetry],
          functionId: 'B',
        },
      });
      await resultB.consumeStream();

      await integration.onStart?.(runA.events.starts[0]);
      await integration.onStart?.(runB.events.starts[0]);
      await integration.onStepStart?.(runA.events.stepStarts[0]);
      await integration.onStepEnd?.(runA.events.stepEnds[0]);
      await integration.onEnd?.(runB.events.ends[0]);
      await integration.onEnd?.(runA.events.ends[0]);

      const traceForA = captured
        .map((body) => body.data.find((item) => item.object === 'trace'))
        .find((trace) => trace?.workflow_name === 'A');
      assert.ok(traceForA);

      const generationSpanForA = captured
        .flatMap((body) => body.data)
        .filter((item) => item.object === 'trace.span')
        .find(
          (span) =>
            span.trace_id === traceForA.id &&
            span.span_data.type === 'generation',
        );
      assert.ok(generationSpanForA);
      assert.strictEqual(generationSpanForA.trace_id, traceForA.id);
    });

    it('captures multi-step runs with one generation span per step', async (t) => {
      const { streamText, tool } = await import('ai');
      await using captured = captureIngestRequests();

      const integration = createOpenAITracesIntegration({
        clock: createClock(),
        apiKey: 'test-key',
        workflowName: 'two-step-workflow',
        batch: { scheduleDelayMs: 60_000 },
      });

      const result = streamText({
        model: createTwoStepToolModel(),
        prompt: 'Weather in London?',
        tools: {
          get_weather: tool({
            description: 'Get weather',
            inputSchema: z.object({ city: z.string() }),
            execute: async ({ city }: { city: string }) => ({ temp: 15, city }),
          }),
        },
        stopWhen: isStepCount(2),
        telemetry: {
          isEnabled: true,
          integrations: [integration],
        },
      });

      await Array.fromAsync(result.textStream);

      await result.finalStep;
      await tracesExported(t, captured);

      assert.strictEqual(captured.length, 1);
      const items = captured[0].data;
      const trace = items.find((item) => item.object === 'trace');
      assert.ok(trace, 'should have a trace');
      assert.strictEqual(traceMetadataValue(trace, 'steps'), 2);

      const generationSpans = items
        .filter((item) => item.object === 'trace.span')
        .filter((span) => span.span_data.type === 'generation');
      assert.strictEqual(generationSpans.length, 2);

      for (const span of generationSpans) {
        assert.notStrictEqual(
          span.ended_at ?? '',
          '',
          'generation spans should be closed',
        );
      }
    });

    it('produces function spans for tool calls', async (t) => {
      const { streamText, tool } = await import('ai');
      await using captured = captureIngestRequests();

      const integration = createOpenAITracesIntegration({
        clock: createClock(),
        apiKey: 'test-key',
        workflowName: 'tool-workflow',
        batch: { scheduleDelayMs: 60_000 },
      });

      const result = streamText({
        model: createTwoStepToolModel(),
        prompt: 'Weather in London?',
        tools: {
          get_weather: tool({
            description: 'Get weather',
            inputSchema: z.object({ city: z.string() }),
            execute: async ({ city }: { city: string }) => ({ temp: 15, city }),
          }),
        },
        stopWhen: isStepCount(2),
        telemetry: {
          isEnabled: true,
          integrations: [integration],
        },
      });

      await Array.fromAsync(result.textStream);

      await result.finalStep;
      await tracesExported(t, captured);

      assert.strictEqual(captured.length, 1);
      const items = captured[0].data;

      const functionSpans = items
        .filter((item) => item.object === 'trace.span')
        .filter((span) => span.span_data.type === 'function');
      assert.ok(
        functionSpans.length >= 1,
        `expected at least 1 function span, got ${functionSpans.length}`,
      );

      const functionSpan = functionSpans[0];
      assert.strictEqual(functionSpan.span_data.name, 'get_weather');
      assert.notStrictEqual(
        functionSpan.ended_at ?? '',
        '',
        'function span should be closed',
      );
      const fnOutput = functionSpan.span_data.output;
      assert.strictEqual(
        typeof fnOutput,
        'string',
        `function output must be a string, got ${typeof fnOutput}`,
      );
      assert.deepStrictEqual(JSON.parse(z.string().parse(fnOutput)), {
        temp: 15,
        city: 'London',
      });
    });

    it('records tool failures using span error data', async (t) => {
      const { streamText, tool } = await import('ai');
      await using captured = captureIngestRequests();
      const integration = createOpenAITracesIntegration({
        clock: createClock(),
        apiKey: 'test-key',
        workflowName: 'failing-tool-workflow',
        batch: { scheduleDelayMs: 60_000 },
      });

      const result = streamText({
        model: createTwoStepToolModel(),
        prompt: 'Run a tool',
        tools: {
          get_weather: tool({
            inputSchema: z.object({ city: z.string() }),
            execute: async (): Promise<string> => {
              throw new Error('boom');
            },
          }),
        },
        stopWhen: isStepCount(2),
        telemetry: {
          isEnabled: true,
          integrations: [integration],
          functionId: 'failing-tool',
        },
      });
      await result.consumeStream();

      await tracesExported(t, captured);

      const functionSpan = captured[0].data
        .filter((item) => item.object === 'trace.span')
        .find((span) => span.span_data.type === 'function');
      assert.ok(functionSpan);
      assert.deepStrictEqual(functionSpan.error, {
        message: 'boom',
        data: {
          name: 'Error',
          stack: functionSpan.error?.data?.stack,
        },
      });
    });

    it('exports a streamText run aborted mid-stream with its open spans ended as errored', async (t) => {
      const { streamText } = await import('ai');
      await using captured = captureIngestRequests();
      const integration = createOpenAITracesIntegration({
        clock: createClock(),
        apiKey: 'test-key',
        workflowName: 'aborted-workflow',
        batch: { scheduleDelayMs: 60_000 },
      });
      const controller = new AbortController();

      const aborted = streamText({
        model: new MockLanguageModelV4({
          doStream: {
            stream: new ReadableStream<LanguageModelV4StreamPart>({
              start(stream) {
                stream.enqueue({ type: 'text-start', id: 'text-1' });
                stream.enqueue({
                  type: 'text-delta',
                  id: 'text-1',
                  delta: 'Hel',
                });
              },
            }),
          },
        }),
        prompt: 'Say hello',
        abortSignal: controller.signal,
        telemetry: { isEnabled: true, integrations: [integration] },
      });
      for await (const part of aborted.stream) {
        if (part.type === 'text-delta') {
          controller.abort(new Error('user cancelled'));
        }
      }
      await tracesExported(t, captured);

      const abortedTrace = captured[0].data
        .filter((item) => item.object === 'trace')
        .at(0);
      assert.ok(abortedTrace);
      const abortedSpans = captured[0].data
        .filter((item) => item.object === 'trace.span')
        .map((span) => ({
          type: span.span_data.type,
          traceId: span.trace_id,
          ended: span.ended_at != null,
          error: span.error?.message,
        }));
      assert.deepStrictEqual(
        abortedSpans.toSorted((a, b) => a.type.localeCompare(b.type)),
        [
          {
            type: 'agent',
            traceId: abortedTrace.id,
            ended: true,
            error: 'user cancelled',
          },
          {
            type: 'generation',
            traceId: abortedTrace.id,
            ended: true,
            error: 'user cancelled',
          },
        ],
      );

      const next = streamText({
        model: createMockModel('Next'),
        prompt: 'Next',
        telemetry: { isEnabled: true, integrations: [integration] },
      });
      await next.consumeStream();
      await tracesExported(t, captured, 2);

      assert.strictEqual(captured.length, 2);
      const nextTrace = captured[1].data
        .filter((item) => item.object === 'trace')
        .at(0);
      assert.ok(nextTrace);
      assert.notStrictEqual(nextTrace.id, abortedTrace.id);
      assert.deepStrictEqual(
        captured[1].data
          .filter((item) => item.object === 'trace.span')
          .map((span) => ({ traceId: span.trace_id, error: span.error })),
        [
          { traceId: nextTrace.id, error: undefined },
          { traceId: nextTrace.id, error: undefined },
        ],
      );
    });

    it('exports a generateText run aborted mid-step with its spans ended as errored', async (t) => {
      const { generateText } = await import('ai');
      await using captured = captureIngestRequests();
      const integration = createOpenAITracesIntegration({
        clock: createClock(),
        apiKey: 'test-key',
        workflowName: 'aborted-generate-workflow',
        batch: { scheduleDelayMs: 60_000 },
      });
      const controller = new AbortController();
      const generating: PromiseWithResolvers<void> = Promise.withResolvers();

      const run = generateText({
        model: new MockLanguageModelV4({
          doGenerate: ({ abortSignal }) => {
            generating.resolve();
            return untilAborted(new Promise<never>(() => {}), abortSignal);
          },
        }),
        prompt: 'Say hello',
        abortSignal: controller.signal,
        telemetry: { isEnabled: true, integrations: [integration] },
      });
      await generating.promise;
      controller.abort(new Error('user cancelled'));
      await assert.rejects(run, { message: 'user cancelled' });
      await tracesExported(t, captured);

      const trace = captured[0].data
        .filter((item) => item.object === 'trace')
        .at(0);
      assert.ok(trace);
      assert.deepStrictEqual(
        captured[0].data
          .filter((item) => item.object === 'trace.span')
          .map((span) => ({
            type: span.span_data.type,
            traceId: span.trace_id,
            ended: span.ended_at != null,
            error: span.error?.message,
          }))
          .toSorted((a, b) => a.type.localeCompare(b.type)),
        [
          {
            type: 'agent',
            traceId: trace.id,
            ended: true,
            error: 'user cancelled',
          },
          {
            type: 'generation',
            traceId: trace.id,
            ended: true,
            error: 'user cancelled',
          },
        ],
      );
    });

    it('respects includeSensitiveData=false for generation and function spans', async (t) => {
      const { streamText, tool } = await import('ai');
      await using captured = captureIngestRequests();

      const integration = createOpenAITracesIntegration({
        clock: createClock(),
        apiKey: 'test-key',
        workflowName: 'private-workflow',
        includeSensitiveData: false,
        batch: { scheduleDelayMs: 60_000 },
      });

      const result = streamText({
        model: createTwoStepToolModel(),
        prompt: 'Secret data',
        tools: {
          get_weather: tool({
            description: 'Get weather',
            inputSchema: z.object({ city: z.string() }),
            execute: async ({ city }: { city: string }) => ({ temp: 15, city }),
          }),
        },
        stopWhen: isStepCount(2),
        telemetry: {
          isEnabled: true,
          integrations: [integration],
        },
      });

      await Array.fromAsync(result.textStream);

      await result.finalStep;
      await tracesExported(t, captured);

      const items = captured[0].data;
      const spans = items.filter((item) => item.object === 'trace.span');

      const generationSpan = spans.find(
        (span) => span.span_data.type === 'generation',
      );
      assert.ok(generationSpan);
      assert.strictEqual(
        generationSpan.span_data.input,
        undefined,
        'generation input should not be recorded',
      );
      assert.strictEqual(
        generationSpan.span_data.output,
        undefined,
        'generation output should not be recorded',
      );

      const functionSpan = spans.find(
        (span) => span.span_data.type === 'function',
      );
      assert.ok(functionSpan);
      assert.strictEqual(
        functionSpan.span_data.input,
        undefined,
        'function input should not be recorded',
      );
      assert.strictEqual(
        functionSpan.span_data.output,
        undefined,
        'function output should not be recorded',
      );
    });
  });

  describe('BatchTraceProcessor', () => {
    it('batches completed traces and spans before exporting', async () => {
      const exported: TraceItem[][] = [];
      const exporter: TracingExporter = {
        async export(items) {
          exported.push(structuredClone(items));
        },
      };

      const processor = new BatchTraceProcessor(exporter, {
        clock: createClock(),
        maxBatchSize: 2,
        maxQueueSize: 10,
        scheduleDelayMs: 60_000,
      });

      processor.onSpanEnd({
        object: 'trace.span',
        id: 'span_1',
        trace_id: 'trace_1',
        started_at: new Date().toISOString(),
        ended_at: new Date().toISOString(),
        span_data: { type: 'agent', name: 'workflow' },
      });
      processor.onSpanEnd({
        object: 'trace.span',
        id: 'span_2',
        trace_id: 'trace_1',
        started_at: new Date().toISOString(),
        ended_at: new Date().toISOString(),
        span_data: { type: 'generation' },
      });
      processor.onTraceEnd({
        object: 'trace',
        id: 'trace_1',
        workflow_name: 'workflow',
      });

      await processor.forceFlush();

      assert.strictEqual(exported.length, 2);
      assert.deepStrictEqual(
        exported[0].map((item) => item.id),
        ['span_1', 'span_2'],
      );
      assert.deepStrictEqual(exported[1], [
        {
          object: 'trace',
          id: 'trace_1',
          workflow_name: 'workflow',
        },
      ]);
    });

    it('retains failed batches so a later flush can retry them', async () => {
      let attempts = 0;
      const exported: TraceItem[][] = [];
      const exporter: TracingExporter = {
        async export(items) {
          attempts += 1;
          if (attempts === 1) {
            throw new Error('fail once');
          }
          exported.push(structuredClone(items));
        },
      };

      const processor = new BatchTraceProcessor(exporter, {
        clock: createClock(),
        maxBatchSize: 2,
        maxQueueSize: 10,
        scheduleDelayMs: 60_000,
      });

      processor.onSpanEnd({
        object: 'trace.span',
        id: 'span_1',
        trace_id: 'trace_1',
        started_at: new Date().toISOString(),
        ended_at: new Date().toISOString(),
        span_data: { type: 'agent', name: 'workflow' },
      });
      processor.onSpanEnd({
        object: 'trace.span',
        id: 'span_2',
        trace_id: 'trace_1',
        started_at: new Date().toISOString(),
        ended_at: new Date().toISOString(),
        span_data: { type: 'generation' },
      });
      processor.onTraceEnd({
        object: 'trace',
        id: 'trace_1',
        workflow_name: 'workflow',
      });

      await assert.rejects(() => processor.forceFlush(), /fail once/);
      await processor.forceFlush();

      assert.deepStrictEqual(
        exported.map((batch) => batch.map((item) => item.id)),
        [['span_1', 'span_2'], ['trace_1']],
      );
    });

    it('logs a failed scheduled flush instead of rejecting, and exports the batch on the next tick', async (t) => {
      const unhandled: unknown[] = [];
      // getTestContext() names the test whose promise rejected, so the listener keeps only this test's own.
      const onUnhandled = (reason: unknown) => {
        if (getTestContext() === t) unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const failure = new Error('ingest endpoint down');
        let attempts = 0;
        const exported: string[][] = [];
        const exporter: TracingExporter = {
          async export(items) {
            attempts += 1;
            if (attempts === 1) {
              throw failure;
            }
            exported.push(items.map((item) => item.id));
          },
        };
        using logged = new ConsoleErrorsRecorder(t);
        const clock = createClock();
        const processor = new BatchTraceProcessor(exporter, {
          clock,
          scheduleDelayMs: 1000,
        });
        processor.start();
        processor.onSpanEnd({
          object: 'trace.span',
          id: 'span_1',
          trace_id: 'trace_1',
          started_at: new Date().toISOString(),
          ended_at: new Date().toISOString(),
          span_data: { type: 'agent', name: 'workflow' },
        });

        await clock.tickAsync(1000);
        await setImmediate();
        assert.deepStrictEqual(unhandled, []);
        assert.deepStrictEqual(logged.calls, [
          ['Tracing exporter failed to export batch', failure],
        ]);

        await clock.tickAsync(1000);
        assert.deepStrictEqual(exported, [['span_1']]);
        await processor.shutdown();
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('logs a failed threshold flush instead of rejecting, and exports the batch on the next flush', async (t) => {
      const unhandled: unknown[] = [];
      // getTestContext() names the test whose promise rejected, so the listener keeps only this test's own.
      const onUnhandled = (reason: unknown) => {
        if (getTestContext() === t) unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const failure = new Error('ingest endpoint down');
        let attempts = 0;
        const exported: string[][] = [];
        const exporter: TracingExporter = {
          async export(items) {
            attempts += 1;
            if (attempts === 1) {
              throw failure;
            }
            exported.push(items.map((item) => item.id));
          },
        };
        using logged = new ConsoleErrorsRecorder(t);
        const processor = new BatchTraceProcessor(exporter, {
          clock: createClock(),
          maxQueueSize: 2,
          exportTriggerRatio: 0.5,
          scheduleDelayMs: 60_000,
        });
        processor.onSpanEnd({
          object: 'trace.span',
          id: 'span_1',
          trace_id: 'trace_1',
          started_at: new Date().toISOString(),
          ended_at: new Date().toISOString(),
          span_data: { type: 'agent', name: 'workflow' },
        });

        await setImmediate();
        assert.deepStrictEqual(unhandled, []);
        assert.deepStrictEqual(logged.calls, [
          ['Tracing exporter failed to export batch', failure],
        ]);

        await processor.forceFlush();
        assert.deepStrictEqual(exported, [['span_1']]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('drops spans and traces that end after shutdown', async () => {
      const exported: string[][] = [];
      const exporter: TracingExporter = {
        async export(items) {
          exported.push(items.map((item) => item.id));
        },
      };
      const processor = new BatchTraceProcessor(exporter, {
        clock: createClock(),
        scheduleDelayMs: 60_000,
      });
      processor.start();
      await processor.shutdown();

      processor.onSpanEnd({
        object: 'trace.span',
        id: 'span_late',
        trace_id: 'trace_late',
        started_at: new Date().toISOString(),
        ended_at: new Date().toISOString(),
        span_data: { type: 'agent', name: 'workflow' },
      });
      processor.onTraceEnd({
        object: 'trace',
        id: 'trace_late',
        workflow_name: 'workflow',
      });
      await processor.forceFlush();

      assert.deepStrictEqual(exported, []);
    });

    it('exports what was queued before shutdown', async () => {
      const exported: string[][] = [];
      const exporter: TracingExporter = {
        async export(items) {
          exported.push(items.map((item) => item.id));
        },
      };
      const processor = new BatchTraceProcessor(exporter, {
        clock: createClock(),
        scheduleDelayMs: 60_000,
      });
      processor.onSpanEnd({
        object: 'trace.span',
        id: 'span_1',
        trace_id: 'trace_1',
        started_at: new Date().toISOString(),
        ended_at: new Date().toISOString(),
        span_data: { type: 'agent', name: 'workflow' },
      });

      await processor.shutdown();

      assert.deepStrictEqual(exported, [['span_1']]);
    });

    it('exports each queued item once when flushes overlap', async () => {
      const release = new Latch();
      const exported: string[][] = [];
      const exporter: TracingExporter = {
        async export(items) {
          exported.push(items.map((item) => item.id));
          await release.wait();
        },
      };
      const processor = new BatchTraceProcessor(exporter, {
        clock: createClock(),
        scheduleDelayMs: 60_000,
      });
      processor.onSpanEnd({
        object: 'trace.span',
        id: 'span_1',
        trace_id: 'trace_1',
        started_at: new Date().toISOString(),
        ended_at: new Date().toISOString(),
        span_data: { type: 'agent', name: 'workflow' },
      });

      const first = processor.forceFlush();
      const second = processor.forceFlush();
      release.open();
      await Promise.all([first, second]);

      assert.deepStrictEqual(exported, [['span_1']]);
    });

    it('a flush that joins one in flight exports what was queued before it', async () => {
      const release = new Latch();
      const exported: string[][] = [];
      const exporter: TracingExporter = {
        async export(items) {
          exported.push(items.map((item) => item.id));
          await release.wait();
        },
      };
      const processor = new BatchTraceProcessor(exporter, {
        clock: createClock(),
        scheduleDelayMs: 60_000,
      });
      processor.onSpanEnd({
        object: 'trace.span',
        id: 'span_1',
        trace_id: 'trace_1',
        started_at: new Date().toISOString(),
        ended_at: new Date().toISOString(),
        span_data: { type: 'agent', name: 'workflow' },
      });
      const first = processor.forceFlush();
      processor.onSpanEnd({
        object: 'trace.span',
        id: 'span_2',
        trace_id: 'trace_1',
        started_at: new Date().toISOString(),
        ended_at: new Date().toISOString(),
        span_data: { type: 'generation' },
      });

      const joined = processor.forceFlush();
      release.open();
      await joined;

      assert.deepStrictEqual(exported, [['span_1'], ['span_2']]);
      await first;
    });

    it('exports queued items on the schedule after start()', async () => {
      const clock = createClock();
      const exported: string[][] = [];
      const exporter: TracingExporter = {
        async export(items) {
          exported.push(items.map((item) => item.id));
        },
      };
      const processor = new BatchTraceProcessor(exporter, {
        clock,
        scheduleDelayMs: 1_000,
      });
      try {
        processor.start();
        processor.onSpanEnd({
          object: 'trace.span',
          id: 'span_1',
          trace_id: 'trace_1',
          started_at: new Date().toISOString(),
          ended_at: new Date().toISOString(),
          span_data: { type: 'agent', name: 'workflow' },
        });

        await clock.tickAsync(999);
        assert.deepStrictEqual(exported, []);
        await clock.tickAsync(1);
        assert.deepStrictEqual(exported, [['span_1']]);
      } finally {
        await processor.shutdown();
      }
      assert.strictEqual(clock.countTimers(), 0);
    });

    it('aborts an export that outlasts exportTimeoutMs', async (t) => {
      const clock = createClock();
      const signals: AbortSignal[] = [];
      const exporter: TracingExporter = {
        export(_items, signal) {
          assert.ok(signal);
          signals.push(signal);
          return untilAborted(new Promise<never>(() => {}), signal);
        },
      };
      const processor = new BatchTraceProcessor(exporter, {
        clock,
        exportTimeoutMs: 60_000,
      });
      processor.onSpanEnd({
        object: 'trace.span',
        id: 'span_1',
        trace_id: 'trace_1',
        started_at: new Date().toISOString(),
        ended_at: new Date().toISOString(),
        span_data: { type: 'agent', name: 'workflow' },
      });

      const flushed = assert.rejects(processor.forceFlush(), {
        name: 'TimeoutError',
      });
      await waitFor(() => assert.strictEqual(signals.length, 1), {
        signal: t.signal,
        interval: 5,
      });
      await clock.tickAsync(59_999);
      assert.strictEqual(signals[0].aborted, false);
      await clock.tickAsync(1);
      assert.strictEqual(signals[0].aborted, true);

      await flushed;
      assert.strictEqual(clock.countTimers(), 0);
    });
  });

  describe('OpenAITracesExporter', () => {
    void it.each(['recovers', 'exhausts retries'] as const, (outcome) =>
      it(`${outcome} after waiting to resend the trace payload`, async (t) => {
        const clock = createClock();
        const bodies: unknown[] = [];
        await using interception = msw.intercept(
          http.post(
            'https://api.openai.com/v1/traces/ingest',
            async ({ request }) => {
              bodies.push(await request.json());
              return new HttpResponse(null, {
                status:
                  outcome === 'recovers' && bodies.length === 2 ? 200 : 503,
              });
            },
          ),
        );
        fakeRandom(t, 0.5);
        const exporter = new OpenAITracesExporter({
          clock,
          apiKey: 'test',
          maxRetries: 2,
          baseDelayMs: 100,
          maxDelayMs: 100,
        });
        const items: TraceItem[] = [
          { object: 'trace', id: 'trace_retry', workflow_name: 'retry-test' },
        ];
        const exported = exporter.export(items);
        const settled =
          outcome === 'recovers'
            ? exported
            : assert.rejects(exported, /Server error 503/);
        await waitFor(() => assert.strictEqual(clock.countTimers(), 1), {
          signal: t.signal,
          interval: 5,
        });
        await clock.tickAsync(99);
        // A resend that started early reaches the interception only after the tick returns, so the wait that is still pending shows it.
        assert.strictEqual(clock.countTimers(), 1);
        assert.deepStrictEqual(bodies, [{ data: items }]);
        await clock.tickAsync(1);
        await settled;
        assert.deepStrictEqual(bodies, [{ data: items }, { data: items }]);
      }),
    );

    const items: TraceItem[] = [
      { object: 'trace', id: 'trace_retry', workflow_name: 'retry-test' },
    ];

    /**
     * Exports `items` to an endpoint that gives `replies` in turn, on a clock
     * that jumps to each timer once the event loop is idle. `sent` holds the
     * time of each request on that clock, so it shows each wait exactly.
     */
    async function exportAgainst(
      replies: ResponseInit[],
      { start = 0, maxDelayMs = 5000 } = {},
    ) {
      const clock = createClock(start);
      const sent: { at: number; body: unknown }[] = [];
      await using interception = msw.intercept(
        http.post(
          'https://api.openai.com/v1/traces/ingest',
          async ({ request }) => {
            const body: unknown = await request.json();
            sent.push({ at: clock.now - start, body });
            return new HttpResponse('the reply', replies[sent.length - 1]);
          },
        ),
      );
      const exporter = new OpenAITracesExporter({
        clock,
        apiKey: 'test',
        maxRetries: 2,
        baseDelayMs: 100,
        maxDelayMs,
      });
      clock.setTickMode({ mode: 'nextAsync' });
      try {
        const [outcome] = await Promise.allSettled([exporter.export(items)]);
        return { outcome, sent };
      } finally {
        clock.setTickMode({ mode: 'manual' });
      }
    }

    it('resends after the seconds of Retry-After on a 429', async () => {
      assert.deepStrictEqual(
        await exportAgainst([
          { status: 429, headers: { 'Retry-After': '1' } },
          { status: 200 },
        ]),
        {
          outcome: { status: 'fulfilled', value: undefined },
          sent: [
            { at: 0, body: { data: items } },
            { at: 1000, body: { data: items } },
          ],
        },
      );
    });

    it('resends at the date of Retry-After on a 429', async () => {
      assert.deepStrictEqual(
        await exportAgainst(
          [
            {
              status: 429,
              headers: { 'Retry-After': 'Sun, 12 Jul 2026 10:00:03 GMT' },
            },
            { status: 200 },
          ],
          { start: Date.parse('2026-07-12T10:00:00.000Z') },
        ),
        {
          outcome: { status: 'fulfilled', value: undefined },
          sent: [
            { at: 0, body: { data: items } },
            { at: 3000, body: { data: items } },
          ],
        },
      );
    });

    it('resends after retry-after-ms on a 503, before Retry-After and its own backoff', async () => {
      assert.deepStrictEqual(
        await exportAgainst([
          {
            status: 503,
            headers: { 'retry-after-ms': '400', 'Retry-After': '1' },
          },
          { status: 200 },
        ]),
        {
          outcome: { status: 'fulfilled', value: undefined },
          sent: [
            { at: 0, body: { data: items } },
            { at: 400, body: { data: items } },
          ],
        },
      );
    });

    it('waits maxDelayMs when Retry-After is longer', async () => {
      assert.deepStrictEqual(
        await exportAgainst([
          { status: 503, headers: { 'Retry-After': '60' } },
          { status: 200 },
        ]),
        {
          outcome: { status: 'fulfilled', value: undefined },
          sent: [
            { at: 0, body: { data: items } },
            { at: 5000, body: { data: items } },
          ],
        },
      );
    });

    it('waits maxDelayMs when baseDelayMs is longer', async (t) => {
      fakeRandom(t, 0.5);
      assert.deepStrictEqual(
        await exportAgainst([{ status: 503 }, { status: 200 }], {
          maxDelayMs: 50,
        }),
        {
          outcome: { status: 'fulfilled', value: undefined },
          sent: [
            { at: 0, body: { data: items } },
            { at: 50, body: { data: items } },
          ],
        },
      );
    });

    void it.each([408, 409, 429] as const, (status) =>
      it(`resends after its own backoff on a ${status} whose Retry-After it cannot read`, async (t) => {
        fakeRandom(t, 0);
        assert.deepStrictEqual(
          await exportAgainst([
            { status, headers: { 'Retry-After': 'soon' } },
            { status: 200 },
          ]),
          {
            outcome: { status: 'fulfilled', value: undefined },
            sent: [
              { at: 0, body: { data: items } },
              { at: 90, body: { data: items } },
            ],
          },
        );
      }),
    );

    void it.each(
      [
        ['a date in the past', 'Sun, 12 Jul 2026 09:59:00 GMT'],
        // Date.parse reads this number as the year 2099.
        ['a negative number', '-2099'],
      ] as const,
      ([name, retryAfter]) =>
        it(`resends after its own backoff on a 503 whose Retry-After is ${name}`, async (t) => {
          fakeRandom(t, 0.5);
          assert.deepStrictEqual(
            await exportAgainst(
              [
                { status: 503, headers: { 'Retry-After': retryAfter } },
                { status: 200 },
              ],
              { start: Date.parse('2026-07-12T10:00:00.000Z') },
            ),
            {
              outcome: { status: 'fulfilled', value: undefined },
              sent: [
                { at: 0, body: { data: items } },
                { at: 100, body: { data: items } },
              ],
            },
          );
        }),
    );

    it('resends after Retry-After on a 503 whose retry-after-ms is negative', async () => {
      assert.deepStrictEqual(
        await exportAgainst([
          {
            status: 503,
            headers: { 'retry-after-ms': '-400', 'Retry-After': '1' },
          },
          { status: 200 },
        ]),
        {
          outcome: { status: 'fulfilled', value: undefined },
          sent: [
            { at: 0, body: { data: items } },
            { at: 1000, body: { data: items } },
          ],
        },
      );
    });

    it('resends at once on a 503 whose Retry-After is 0', async () => {
      assert.deepStrictEqual(
        await exportAgainst([
          { status: 503, headers: { 'Retry-After': '0' } },
          { status: 200 },
        ]),
        {
          outcome: { status: 'fulfilled', value: undefined },
          sent: [
            { at: 0, body: { data: items } },
            { at: 0, body: { data: items } },
          ],
        },
      );
    });

    void it.each(
      [
        [
          { baseDelayMs: 0 },
          'baseDelayMs must be a positive number of milliseconds, not 0',
        ],
        [
          { maxDelayMs: 0 },
          'maxDelayMs must be a positive, finite number of milliseconds, not 0',
        ],
        [
          { maxDelayMs: Infinity },
          'maxDelayMs must be a positive, finite number of milliseconds, not Infinity',
        ],
      ] as const,
      ([delays, message]) =>
        it(`refuses a delay: ${message}`, () => {
          assert.throws(
            () =>
              new OpenAITracesExporter({
                clock: createClock(),
                apiKey: 'test',
                ...delays,
              }),
            { name: 'RangeError', message },
          );
        }),
    );

    /**
     * Flushes one trace through a BatchTraceProcessor, both with their default
     * options. The export timeout holds one timer, so a second one shows that
     * the exporter waits; only then does the clock move, and a request takes
     * no time on it.
     */
    async function flushAgainst(t: TestContext, replies: ResponseInit[]) {
      const clock = createClock();
      const sent: number[] = [];
      await using interception = msw.intercept(
        http.post('https://api.openai.com/v1/traces/ingest', () => {
          sent.push(clock.now);
          return new HttpResponse('the reply', replies[sent.length - 1]);
        }),
      );
      const processor = new BatchTraceProcessor(
        new OpenAITracesExporter({ clock, apiKey: 'test' }),
        { clock },
      );
      processor.onTraceEnd({
        object: 'trace',
        id: 'trace_retry',
        workflow_name: 'retry-test',
      });
      const flushed = Promise.allSettled([processor.forceFlush()]);
      for (;;) {
        const settled = await Promise.race([
          flushed,
          waitFor(() => assert.strictEqual(clock.countTimers(), 2), {
            signal: t.signal,
            interval: 5,
          }),
        ]);
        if (settled) return { outcome: settled[0], sent };
        await clock.tickAsync(1000);
      }
    }

    it('delivers a batch after a long Retry-After within the default export timeout', async (t) => {
      assert.deepStrictEqual(
        await flushAgainst(t, [
          { status: 429, headers: { 'Retry-After': '60' } },
          { status: 200 },
        ]),
        {
          outcome: { status: 'fulfilled', value: undefined },
          sent: [0, 10_000],
        },
      );
    });

    it('rejects a batch with the 429 that outlasts the retries within the default export timeout', async (t) => {
      assert.deepStrictEqual(
        await flushAgainst(t, [
          { status: 429, headers: { 'Retry-After': '60' } },
          { status: 429, headers: { 'Retry-After': '60' } },
          { status: 429, headers: { 'Retry-After': '60' } },
        ]),
        {
          outcome: {
            status: 'rejected',
            reason: new OpenAIExportError(429, 'the reply'),
          },
          sent: [0, 10_000, 20_000],
        },
      );
    });

    it('rejects with the status and the body of a 429 that outlasts the retries', async () => {
      assert.deepStrictEqual(
        await exportAgainst([
          { status: 429, headers: { 'Retry-After': '1' } },
          { status: 429, headers: { 'Retry-After': '1' } },
        ]),
        {
          outcome: {
            status: 'rejected',
            reason: new OpenAIExportError(429, 'the reply'),
          },
          sent: [
            { at: 0, body: { data: items } },
            { at: 1000, body: { data: items } },
          ],
        },
      );
    });

    it('rejects a 503 with x-should-retry: false after one attempt', async () => {
      assert.deepStrictEqual(
        await exportAgainst([
          { status: 503, headers: { 'x-should-retry': 'false' } },
          { status: 200 },
        ]),
        {
          outcome: {
            status: 'rejected',
            reason: new OpenAIExportError(503, 'the reply'),
          },
          sent: [{ at: 0, body: { data: items } }],
        },
      );
    });

    it('rejects a 400 after one attempt', async () => {
      assert.deepStrictEqual(
        await exportAgainst([
          { status: 400, headers: { 'Retry-After': '1' } },
          { status: 200 },
        ]),
        {
          outcome: {
            status: 'rejected',
            reason: new OpenAIExportError(400, 'the reply'),
          },
          sent: [{ at: 0, body: { data: items } }],
        },
      );
    });

    it('rejects with the reason of an abort during the wait and sends nothing more', async (t) => {
      const clock = createClock();
      const bodies: unknown[] = [];
      await using interception = msw.intercept(
        http.post(
          'https://api.openai.com/v1/traces/ingest',
          async ({ request }) => {
            bodies.push(await request.json());
            return new HttpResponse(null, {
              status: 429,
              headers: { 'Retry-After': '1' },
            });
          },
        ),
      );
      const exporter = new OpenAITracesExporter({ clock, apiKey: 'test' });
      const controller = new AbortController();
      const exported = exporter.export(items, controller.signal);
      await Promise.race([
        exported,
        waitFor(() => assert.strictEqual(clock.countTimers(), 1), {
          signal: t.signal,
          interval: 5,
        }),
      ]);

      const reason = new Error('shutting down');
      controller.abort(reason);

      await assert.rejects(exported, (error) => error === reason);
      assert.strictEqual(clock.countTimers(), 0);
      assert.deepStrictEqual(bodies, [{ data: items }]);
    });

    it('throws on missing API key', async () => {
      const exporter = new OpenAITracesExporter({
        clock: createClock(),
        apiKey: '',
      });
      await assert.rejects(
        () =>
          exporter.export([
            {
              object: 'trace',
              id: 'trace_abc',
              workflow_name: 'test',
            },
          ]),
        /API key is required/,
      );
    });

    it('skips export for empty items', async () => {
      const exporter = new OpenAITracesExporter({
        clock: createClock(),
        apiKey: 'test',
      });
      await exporter.export([]);
    });
  });

  describe('ID generators', () => {
    it('generates correct trace ID format', async () => {
      const { groupId, spanId, traceId } =
        await import('@deepagents/context/tracing');

      const tid = traceId();
      assert.ok(tid.startsWith('trace_'));
      assert.strictEqual(tid.length, 38);

      const sid = spanId();
      assert.ok(sid.startsWith('span_'));
      assert.strictEqual(sid.length, 29);

      const gid = groupId();
      assert.ok(gid.startsWith('group_'));
      assert.strictEqual(gid.length, 30);
    });
  });
});

describe('OpenAI Traces wire format', () => {
  it('sends generation span input as an array of message objects on the wire', async (t) => {
    const { streamText } = await import('ai');
    await using captured = captureIngestRequests();

    const integration = createOpenAITracesIntegration({
      clock: createClock(),
      apiKey: 'test-key',
      workflowName: 'wire-test',
      batch: { scheduleDelayMs: 60_000 },
    });

    const result = streamText({
      model: createMockModel(),
      prompt: 'Say hello',
      telemetry: {
        isEnabled: true,
        integrations: [integration],
      },
    });

    await Array.fromAsync(result.textStream);
    await result.finalStep;
    await tracesExported(t, captured);

    assert.ok(captured.length >= 1, 'should have posted to /v1/traces/ingest');
    const genSpan = spansOfType(captured[0], 'generation').at(0);
    assert.ok(genSpan, 'expected a generation span in the exported body');

    const input = genSpan.span_data.input;
    assert.ok(
      Array.isArray(input),
      `span_data.input must be an array of message objects, got ${typeof input}`,
    );
    assert.ok(
      input.every((item) => item != null && typeof item === 'object'),
      'every element of span_data.input must be an object (matches OpenAI traces schema)',
    );
  });

  it('sends generation span output as an array of message objects on the wire', async (t) => {
    const { streamText } = await import('ai');
    await using captured = captureIngestRequests();

    const integration = createOpenAITracesIntegration({
      clock: createClock(),
      apiKey: 'test-key',
      workflowName: 'wire-test',
      batch: { scheduleDelayMs: 60_000 },
    });

    const result = streamText({
      model: createMockModel(),
      prompt: 'Say hello',
      telemetry: {
        isEnabled: true,
        integrations: [integration],
      },
    });

    await Array.fromAsync(result.textStream);
    await result.finalStep;
    await tracesExported(t, captured);

    const genSpan = spansOfType(captured[0], 'generation').at(0);
    assert.ok(genSpan, 'expected a generation span');
    const output = genSpan.span_data.output;
    assert.ok(
      Array.isArray(output),
      `span_data.output must be an array of message objects, got ${typeof output}`,
    );
    assert.ok(
      output.every((item) => item != null && typeof item === 'object'),
      'every element of span_data.output must be an object',
    );
  });

  it('serializes function span input and output as JSON strings on the wire', async (t) => {
    const { streamText, tool } = await import('ai');
    await using captured = captureIngestRequests();

    const integration = createOpenAITracesIntegration({
      clock: createClock(),
      apiKey: 'test-key',
      workflowName: 'wire-tool-test',
      batch: { scheduleDelayMs: 60_000 },
    });

    const result = streamText({
      model: createTwoStepToolModel(),
      prompt: 'Weather in London?',
      tools: {
        get_weather: tool({
          description: 'Get weather',
          inputSchema: z.object({ city: z.string() }),
          execute: async ({ city }: { city: string }) => ({ temp: 15, city }),
        }),
      },
      stopWhen: isStepCount(2),
      telemetry: {
        isEnabled: true,
        integrations: [integration],
      },
    });

    await Array.fromAsync(result.textStream);
    await result.finalStep;
    await tracesExported(t, captured);

    const fnSpan = spansOfType(captured[0], 'function').at(0);
    assert.ok(fnSpan, 'expected a function span in the exported body');
    const input = fnSpan.span_data.input;
    const output = fnSpan.span_data.output;
    assert.strictEqual(typeof input, 'string', 'function input must be string');
    assert.strictEqual(
      typeof output,
      'string',
      'function output must be string',
    );
    assert.deepStrictEqual(JSON.parse(z.string().parse(input)), {
      city: 'London',
    });
    assert.deepStrictEqual(JSON.parse(z.string().parse(output)), {
      temp: 15,
      city: 'London',
    });
  });

  it('does not include total_tokens in generation span_data.usage on the wire', async (t) => {
    const { streamText } = await import('ai');
    await using captured = captureIngestRequests();

    const integration = createOpenAITracesIntegration({
      clock: createClock(),
      apiKey: 'test-key',
      workflowName: 'usage-keys',
      batch: { scheduleDelayMs: 60_000 },
    });

    const result = streamText({
      model: createMockModel(),
      prompt: 'Hello',
      telemetry: {
        isEnabled: true,
        integrations: [integration],
      },
    });
    await Array.fromAsync(result.textStream);
    await result.finalStep;
    await tracesExported(t, captured);

    const genSpan = spansOfType(captured[0], 'generation').at(0);
    assert.ok(genSpan, 'expected a generation span');
    assert.strictEqual(genSpan.span_data.type, 'generation');
    const usage = genSpan.span_data.usage;
    assert.ok(usage, 'generation span should include usage');
    assert.ok(
      !('total_tokens' in usage),
      `span_data.usage must not contain total_tokens (OpenAI rejects it as unknown_parameter), got keys: ${Object.keys(usage).join(', ')}`,
    );
  });

  it('omits function span input/output from the wire when their in-memory value is null', async () => {
    await using captured = captureIngestRequests();
    const exporter = new OpenAITracesExporter({
      clock: createClock(),
      apiKey: 'test-key',
    });

    await exporter.export([
      {
        object: 'trace.span',
        id: 'span_fn_null',
        trace_id: 'trace_fn_null',
        started_at: new Date().toISOString(),
        ended_at: new Date().toISOString(),
        span_data: {
          type: 'function',
          name: 'no_args_tool',
          input: null,
          output: null,
        },
      },
    ]);

    assert.strictEqual(captured.length, 1);
    const span = spansOfType(captured[0], 'function').at(0);
    assert.ok(span, 'function span should be on the wire');
    const data = span.span_data;
    assert.ok(
      !('input' in data),
      `span_data.input must be omitted for null input, got ${JSON.stringify(data.input)}`,
    );
    assert.ok(
      !('output' in data),
      `span_data.output must be omitted for null output, got ${JSON.stringify(data.output)}`,
    );
  });

  it('stringifies transcription span input and output on the wire', async () => {
    await using captured = captureIngestRequests();
    const exporter = new OpenAITracesExporter({
      clock: createClock(),
      apiKey: 'test-key',
    });

    await exporter.export([
      {
        object: 'trace.span',
        id: 'span_tx',
        trace_id: 'trace_tx',
        started_at: new Date().toISOString(),
        ended_at: new Date().toISOString(),
        span_data: {
          type: 'transcription',
          model: 'whisper-1',
          input: { audio_url: 'https://example.com/a.wav' },
          output: { text: 'hello world' },
        },
      },
    ]);

    assert.strictEqual(captured.length, 1);
    const span = spansOfType(captured[0], 'transcription').at(0);
    assert.ok(span, 'transcription span should be on the wire');
    const input = span.span_data.input;
    const output = span.span_data.output;
    assert.strictEqual(
      typeof input,
      'string',
      `transcription span_data.input must be a JSON string per openai-agents spec, got ${typeof input}`,
    );
    assert.strictEqual(
      typeof output,
      'string',
      `transcription span_data.output must be a JSON string per openai-agents spec, got ${typeof output}`,
    );
    assert.deepStrictEqual(JSON.parse(z.string().parse(input)), {
      audio_url: 'https://example.com/a.wav',
    });
    assert.deepStrictEqual(JSON.parse(z.string().parse(output)), {
      text: 'hello world',
    });
  });

  it('validates the full wire schema across generation and function spans in one flow', async (t) => {
    const { streamText, tool } = await import('ai');
    await using captured = captureIngestRequests();

    const integration = createOpenAITracesIntegration({
      clock: createClock(),
      apiKey: 'test-key',
      workflowName: 'wire-schema-full',
      batch: { scheduleDelayMs: 60_000 },
    });

    const result = streamText({
      model: createTwoStepToolModel(),
      prompt: 'Weather in London?',
      tools: {
        get_weather: tool({
          description: 'Get weather',
          inputSchema: z.object({ city: z.string() }),
          execute: async ({ city }: { city: string }) => ({ temp: 15, city }),
        }),
      },
      stopWhen: isStepCount(2),
      telemetry: {
        isEnabled: true,
        integrations: [integration],
      },
    });

    await Array.fromAsync(result.textStream);
    await result.finalStep;
    await tracesExported(t, captured);

    const spans = captured.flatMap((body) =>
      body.data.filter((item) => item.object === 'trace.span'),
    );

    const violations = assertWireSchema(spans);
    assert.deepStrictEqual(
      violations,
      [],
      `wire schema violations detected (these would return 400 from OpenAI):\n${violations.join('\n')}`,
    );

    const hasGeneration = spans.some((s) => s.span_data.type === 'generation');
    const hasFunction = spans.some((s) => s.span_data.type === 'function');
    assert.ok(hasGeneration, 'test must exercise generation spans');
    assert.ok(hasFunction, 'test must exercise function spans');
  });

  it('disambiguates concurrent runs with distinct prompts and no other discriminator', async (t) => {
    const { streamText } = await import('ai');
    await using captured = captureIngestRequests();

    const integration = createOpenAITracesIntegration({
      clock: createClock(),
      apiKey: 'test-key',
      workflowName: 'disambiguation-workflow',
      batch: { scheduleDelayMs: 60_000 },
    });

    async function run(prompt: string) {
      const result = streamText({
        model: createMockModel(prompt),
        prompt,
        telemetry: {
          isEnabled: true,
          integrations: [integration],
        },
      });
      await Array.fromAsync(result.textStream);
      await result.finalStep;
    }

    await Promise.all([run('Alpha'), run('Beta')]);
    await tracesExported(t, captured, 2);

    const allItems = captured.flatMap((body) => body.data);
    const traces = allItems.filter((item) => item.object === 'trace');
    assert.strictEqual(traces.length, 2, 'each run must emit its own trace');
    assert.strictEqual(
      new Set(traces.map((t) => t.id)).size,
      2,
      'trace ids must be distinct',
    );

    const spans = allItems.filter((item) => item.object === 'trace.span');

    const generationByTrace = new Map<string, string>();
    for (const span of spans) {
      if (span.span_data.type !== 'generation') continue;
      const input = span.span_data.input;
      if (!Array.isArray(input)) continue;
      const firstMessage: unknown = input[0];
      generationByTrace.set(
        span.trace_id,
        JSON.stringify(
          isRecord(firstMessage) ? firstMessage.content : undefined,
        ),
      );
    }

    assert.strictEqual(
      generationByTrace.size,
      2,
      'each trace must own its own generation span',
    );
    const texts = [...generationByTrace.values()].join('|');
    assert.ok(
      texts.includes('Alpha'),
      'one trace should carry the Alpha prompt',
    );
    assert.ok(texts.includes('Beta'), 'one trace should carry the Beta prompt');
  });
});
