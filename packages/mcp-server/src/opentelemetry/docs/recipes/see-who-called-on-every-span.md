# Recipe: See who called on every span

**Use case.** Find all that one user or one conversation did on your MCP server, by an attribute on each OpenTelemetry span: the tool call and every step below it.

**What you need.** Node.js, and the packages `@deepagents/mcp-server`, `@modelcontextprotocol/server`, `zod`, `@opentelemetry/api`, `@opentelemetry/context-async-hooks`, `@opentelemetry/core` and `@opentelemetry/sdk-trace`. No network, key or container.

## The steps

1. Start OpenTelemetry with `AlwaysOnSampler`, a `CallerPropagator` that names the client's keys, and a `CallerSpanProcessor` before the exporter.
2. Build each `McpServer` with `{ openTelemetry: true }`.
3. Call the MCP handler inside `withCaller`, with the user that your sign-in gave.

## The program

```ts title="who-called.ts"
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { context, propagation, trace } from '@opentelemetry/api';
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
import { z } from 'zod';

import { McpServerPrimitives, McpServerTool } from '@deepagents/mcp-server';
import {
  CallerPropagator,
  CallerSpanProcessor,
  withCaller,
} from '@deepagents/mcp-server/opentelemetry';

// 1. Start OpenTelemetry once, before the server gets a request.
const exporter = new InMemorySpanExporter();
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
propagation.setGlobalPropagator(
  new CompositePropagator({
    propagators: [
      new W3CTraceContextPropagator(),
      new CallerPropagator({
        'gen_ai.conversation.id': ['com.anthropic/session'],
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

// 2. A server with one tool, which does one step with a span of its own.
type RequestContext = { scopes: string[] };

const findTicket = new McpServerTool({
  name: 'find_ticket',
  description: 'Finds a support ticket by its id.',
  access: (caller: RequestContext): caller is RequestContext =>
    caller.scopes.includes('tickets:read'),
  inputSchema: z.object({ id: z.string() }),
  handler: ({ id }) => {
    const step = trace.getTracer('support').startSpan('read ticket');
    const text = `Ticket ${id} is open`;
    step.end();
    return { content: [{ type: 'text', text }] };
  },
});
const primitives = new McpServerPrimitives([findTicket]);

const handler = createMcpHandler(
  ({ authInfo }) => {
    const server = new McpServer(
      { name: 'support', version: '1.0.0' },
      { openTelemetry: true },
    );
    primitives.registerAll(server, { scopes: authInfo?.scopes ?? [] });
    return server;
  },
  { legacy: 'stateless' },
);

// 3. One call, with the `_meta` that Claude sends.
const request = new Request('http://support.test/mcp', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': '2025-11-25',
  },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'find_ticket',
      arguments: { id: '7' },
      _meta: { 'com.anthropic/session': 'conversation-1' },
    },
  }),
});

// 4. Your sign-in gives the user and the scopes. Here they are fixed.
const user = 'ada';
const authInfo = {
  token: 'verified-token',
  clientId: 'claude',
  scopes: ['tickets:read'],
};
const response = await withCaller({ 'user.id': user }, () =>
  handler.fetch(request, { authInfo }),
);
console.log(await response.text());

// 5. Who called, on each span.
for (const { name, attributes } of exporter.getFinishedSpans()) {
  console.log({
    span: name,
    user: attributes['user.id'],
    conversation: attributes['gen_ai.conversation.id'],
  });
}

await handler.close();
```

Run it with `node who-called.ts`.

Output:

```
event: message
data: {"result":{"content":[{"type":"text","text":"Ticket 7 is open"}]},"jsonrpc":"2.0","id":1}


{ span: 'read ticket', user: 'ada', conversation: 'conversation-1' }
{
  span: 'tools/call find_ticket',
  user: 'ada',
  conversation: 'conversation-1'
}
```

## Why it works

The SDK makes the span `tools/call find_ticket` and reads the `_meta` of the request through OpenTelemetry's global propagator. `CallerPropagator` is part of that propagator: it takes the values of the keys you named and keeps them in the OpenTelemetry context. `withCaller` puts the user in the same context. `CallerSpanProcessor` copies both on each span when it starts, so the tool's own span, `read ticket`, has them with no code in the tool.

To add another client, add its key to the table that `CallerPropagator` takes. For Codex, which sends `threadId`:

```ts
new CallerPropagator({
  'gen_ai.conversation.id': ['com.anthropic/session', 'threadId'],
});
```

## Things to know

- **The user comes from your server, never from the client.** What `withCaller` sets wins over what a client sends for the same attribute.
- **Without `AlwaysOnSampler`, a caller can switch your spans off.** The default sampler obeys a `traceparent` that says "not sampled".
- **Not every client sends a conversation.** The attribute is then absent. See [What each client sends](../../README.md#what-each-client-sends-in-_meta).
- **In production**, use `BatchSpanProcessor` with your exporter in place of `SimpleSpanProcessor` with `InMemorySpanExporter`.
