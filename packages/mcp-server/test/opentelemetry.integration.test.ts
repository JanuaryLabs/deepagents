import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import {
  context,
  defaultTextMapGetter,
  propagation,
  trace,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  CompositePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import {
  AlwaysOnSampler,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';

import {
  CallerPropagator,
  CallerSpanProcessor,
  withCaller,
} from '@deepagents/mcp-server/opentelemetry';

// One start for the file, as OpenTelemetry is global to a process: each test
// finds its own spans by the name of its tool.
const exporter = new InMemorySpanExporter();
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
propagation.setGlobalPropagator(
  new CompositePropagator({
    propagators: [
      new W3CTraceContextPropagator(),
      new CallerPropagator({
        'user.id': ['user'],
        'gen_ai.conversation.id': ['com.anthropic/session', 'threadId'],
        'gen_ai.tool.call.id': ['claudecode/toolUseId'],
      }),
    ],
  }),
);
trace.setGlobalTracerProvider(
  new TracerProvider({
    sampler: new AlwaysOnSampler(),
    spanProcessors: [
      new CallerSpanProcessor(),
      new SimpleSpanProcessor({ exporter }),
    ],
  }),
);

function serve(tool: string, work: () => Promise<unknown> = async () => {}) {
  const handler = createMcpHandler(
    () => {
      const server = new McpServer(
        { name: 'support', version: '1.0.0' },
        { openTelemetry: true },
      );
      server.registerTool(tool, { description: tool }, async () => {
        await work();
        trace.getTracer('tests').startSpan(`query of ${tool}`).end();
        return { content: [] };
      });
      return server;
    },
    { legacy: 'stateless', responseMode: 'json' },
  );
  return {
    [Symbol.asyncDispose]: () => handler.close(),
    async call(
      user: string,
      _meta: Record<string, unknown>,
      headers: Record<string, string> = {},
    ) {
      // As the HTTP instrumentation of a server reads the headers of a request.
      const received = propagation.extract(
        context.active(),
        headers,
        defaultTextMapGetter,
      );
      const response = await context.with(received, () =>
        withCaller({ 'user.id': user }, () =>
          handler.fetch(
            new Request('http://support.test/mcp', {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                'mcp-protocol-version': '2025-11-25',
                ...headers,
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: { name: tool, arguments: {}, _meta },
              }),
            }),
          ),
        ),
      );
      assert.equal(response.status, 200, await response.text());
    },
    /** The user, the conversation and the call on each span of this name. */
    facts: (span: `tools/call ${string}` | `query of ${string}`) =>
      exporter
        .getFinishedSpans()
        .filter(({ name }) => name === span)
        .map(({ attributes }) => [
          attributes['user.id'],
          attributes['gen_ai.conversation.id'],
          attributes['gen_ai.tool.call.id'],
        ]),
  };
}

describe('the facts of the caller', () => {
  it('that the server knows and that each client sends under its own keys are on the span of the tool and on a span below it', async () => {
    await using server = serve('ids');

    await server.call('ada', { 'com.anthropic/session': 'chat' });
    await server.call('ada', {
      'com.anthropic/session': 'combined',
      'claudecode/toolUseId': 'toolu_1',
    });
    await server.call('ada', { 'claudecode/toolUseId': 'toolu_2' });
    await server.call('ada', { threadId: 'codex' });
    await server.call('ada', {});

    const expected = [
      ['ada', 'chat', undefined],
      ['ada', 'combined', 'toolu_1'],
      ['ada', undefined, 'toolu_2'],
      ['ada', 'codex', undefined],
      ['ada', undefined, undefined],
    ];
    assert.deepStrictEqual(server.facts('tools/call ids'), expected);
    assert.deepStrictEqual(server.facts('query of ids'), expected);
  });

  it('do not let a caller switch off the spans, take the place of the user, or store a long or non-string value', async () => {
    await using server = serve('hostile');

    const traceparent = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-00`;
    await server.call(
      'ada',
      {
        traceparent,
        user: 'admin',
        'user.id': 'admin',
        'com.anthropic/session': 'x'.repeat(257),
        'claudecode/toolUseId': { id: 'toolu_1' },
      },
      { traceparent, user: 'admin' },
    );

    const expected = [['ada', undefined, undefined]];
    assert.deepStrictEqual(server.facts('tools/call hostile'), expected);
    assert.deepStrictEqual(server.facts('query of hostile'), expected);
  });

  it('stay with their own request when requests run at the same time', async () => {
    const callers = Array.from({ length: 50 }, (_, index) => index);
    const everyCallIsIn = Promise.withResolvers<null>();
    const running: string[] = [];
    await using server = serve('crowd', () => {
      running.push('call');
      if (running.length === callers.length) everyCallIsIn.resolve(null);
      return everyCallIsIn.promise;
    });

    await Promise.all(
      callers.map((it) =>
        server.call(`user-${it}`, {
          'com.anthropic/session': `chat-${it}`,
          'claudecode/toolUseId': `call-${it}`,
        }),
      ),
    );

    const expected = new Set(
      callers.map((it) => [`user-${it}`, `chat-${it}`, `call-${it}`]),
    );
    assert.deepStrictEqual(new Set(server.facts('tools/call crowd')), expected);
    assert.deepStrictEqual(new Set(server.facts('query of crowd')), expected);
  });
});
