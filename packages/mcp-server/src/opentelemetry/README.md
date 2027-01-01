# Who called and what a tool was given, on the spans of an MCP server

Puts facts about the caller, such as the user, the conversation and the id of the tool call, on the spans of a request. The MCP SDK makes the spans; this subpath only labels them. The keys that a client sends are your settings: the package knows no client by name.

```ts
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { startNodeSdk } from '@opentelemetry/sdk-node';
import { AlwaysOnSampler, BatchSpanProcessor } from '@opentelemetry/sdk-trace';

import {
  CallerPropagator,
  CallerSpanProcessor,
  withCaller,
} from '@deepagents/mcp-server/opentelemetry';

import { app, exporter, handler, userOf } from './app.ts';

startNodeSdk({
  // The default sampler obeys a caller that says "not sampled", and drops its request.
  sampler: new AlwaysOnSampler(),
  propagators: [
    new W3CTraceContextPropagator(),
    new CallerPropagator({
      'gen_ai.conversation.id': ['com.anthropic/session', 'threadId'],
      'gen_ai.tool.call.id': ['claudecode/toolUseId'],
    }),
  ],
  // Before the exporter.
  spanProcessors: [
    new CallerSpanProcessor(),
    new BatchSpanProcessor({ exporter }),
  ],
});

app.post('/mcp', async (c) => {
  const user = await userOf(c.req.raw);
  return withCaller({ 'user.id': user.id }, () => handler.fetch(c.req.raw));
});
```

`startNodeSdk` is in `@opentelemetry/sdk-node` 0.303.0. The recipe makes the same settings without it. Build each `McpServer` with `{ openTelemetry: true }`.

What `withCaller` sets wins over what a client sends for the same attribute. When a client can send a fact under more than one key, the first key in the list that has a value wins. No fact is sent on to another service.

## Recipe

[See who called on every span](./docs/recipes/see-who-called-on-every-span.md): a program that runs with no network, key or container.

## Record the input and the output of each tool call

```ts
import { McpServerPrimitives } from '@deepagents/mcp-server';
import { recordToolCalls } from '@deepagents/mcp-server/opentelemetry';

import { findTicket } from './primitives.ts';

export const primitives = new McpServerPrimitives([findTicket], {
  observe: { clock: globalThis, observers: [recordToolCalls] },
});
```

**Inputs and outputs can hold private data, and they go wherever your spans go.** To record nothing, leave the observer out.

Both attributes are objects in the shape of OpenTelemetry's GenAI convention, on the SDK's `tools/call` span:

| Attribute                    | Value                                                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `gen_ai.tool.call.arguments` | the input, after the tool's schema parsed it; absent for a tool without a schema                                               |
| `gen_ai.tool.call.result`    | `value`, the `structuredContent`, and `parts`, the `content` blocks; absent when the handler threw or asked the user for input |

A call refused by its schema never reaches the handler, so it records neither.

## What each client sends in `_meta`

| Key                     | Fact         | Sent by                                                 | How it is known                                            |
| ----------------------- | ------------ | ------------------------------------------------------- | ---------------------------------------------------------- |
| `com.anthropic/session` | conversation | Claude (claude.ai and Claude's desktop and mobile apps) | undocumented by Anthropic, and not sent by every account   |
| `claudecode/toolUseId`  | tool call    | Claude Code and Claude's Cowork                         | undocumented by Anthropic                                  |
| `threadId`              | conversation | Codex                                                   | read in its source at `openai/codex` `cfbdbdcc4a`, not run |

An undocumented key can change or go without notice.

## Limits

- Of the facts about the caller, only a string of 1 to 256 characters is stored. Codex's `x-codex-turn-metadata` is an object, so it is out of reach.
- The MCP SDK reads `_meta` only with `openTelemetry: true`, from 2.5.0.
- What a client sends is on the span of the MCP request and the spans below it. A span that was already open, such as the one of the HTTP request, gets only what `withCaller` sets.
- The input and the output of a tool call have no size limit here. Your exporter or your backend can have one.
- Every key is optional: a fact that the client does not send is absent from the spans.
- A client chooses the values it sends. Do not decide access by them.
