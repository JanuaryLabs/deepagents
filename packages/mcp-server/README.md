# @deepagents/mcp-server

> **Design for review: no code yet.** This folder is the API on paper. It has no package.json and no tsconfig until each decision in [docs/adr](./docs/adr) has been ruled on.

Define the tools, prompts and resources of an MCP server as values, decide who is offered each one, and report each call. The package is a layer over the official SDK, [`@modelcontextprotocol/server`](https://github.com/modelcontextprotocol/typescript-sdk) 2.6.0, and adds four things the SDK lacks: a primitive as a value at module scope, typed request values in the handler, one access rule for all three kinds, and one event for each call.

The SDK keeps everything it already does: serving over HTTP (`createMcpHandler`), a server for each request, both protocol eras, input and output validation, MCP Apps, OpenTelemetry spans and skills. Your code calls the SDK for these directly.

A behavior stated here as a fact was probed on SDK 2.6.0 with a prototype of this design. What was not probed is in [Open](#open).

## Scope

| Now (first release)                                                                       | Later                                                                                                                               | Never                                                                                                   |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `McpServerTool`, `McpServerPrompt` (with `argsSchema`), `McpServerResource` (a fixed URI) | `McpServerResourceTemplate`: a URI template passes variables to its handler, so it needs its own handler shape and so its own class | Token verification and OAuth metadata: at a third consumer they go to a zukhruf package (#8603, #8604)  |
| `access`: a required type guard on every primitive                                        | A ready subscriber that times calls with a clock                                                                                    | HTTP hosting: the SDK's `createMcpHandler` owns it                                                      |
| `McpServerPrimitives` and `registerAll(server, context)`                                  | Routing an error the SDK caught to its own request, around `createMcpHandler`                                                       | Result helpers: the SDK writes the JSON text itself when a tool declares `outputSchema`                 |
| The call event: `McpCall` on a `TracingChannel` the host creates                          |                                                                                                                                     | An error class, an error hook or masking for handler errors (proposed for the owner's ruling, ADR 0007) |
| `McpDuplicatePrimitiveError`, `McpPrimitivesAlreadyRegisteredError`                       |                                                                                                                                     | Skill files as prompts: the SDK's `ext/skills` owns skills                                              |
|                                                                                           |                                                                                                                                     | Ranked audiences (`everyone < staff < admin`): the host writes its own guards                           |

## Define a tool, a prompt and a resource

```ts
import { z } from 'zod';

import {
  McpServerPrompt,
  McpServerResource,
  McpServerTool,
} from '@deepagents/mcp-server';

import { everyone, staff } from './access.ts';

export const findTicket = new McpServerTool({
  name: 'find_ticket',
  title: 'Find a ticket',
  access: staff,
  description: (context) =>
    `Find a ticket that ${context.user.email} may read.`,
  inputSchema: z.object({ id: z.string() }),
  outputSchema: z.object({ id: z.string(), subject: z.string() }),
  annotations: { readOnlyHint: true },
  handler: async ({ id }, { context, mcp }) => ({
    structuredContent: await context.tickets.find(id, {
      reader: context.user.email,
      signal: mcp.mcpReq.signal,
    }),
  }),
});

export const replyToTicket = new McpServerPrompt({
  name: 'reply_to_ticket',
  access: staff,
  argsSchema: z.object({ id: z.string() }),
  handler: ({ id }, { context }) => ({
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text: `Write a reply to ticket ${id}, signed ${context.user.email}.`,
        },
      },
    ],
  }),
});

export const openingHours = new McpServerResource({
  name: 'opening_hours',
  uri: 'support://opening-hours',
  access: everyone,
  mimeType: 'text/plain',
  handler: (uri) => ({
    contents: [{ uri: uri.href, text: 'Monday to Friday, 9:00 to 17:00' }],
  }),
});
```

Each primitive is a module constant, so it needs no server. The three constructors have the same shape: the SDK's own registration fields, plus `name`, `access` and `handler`. `title`, `annotations`, `icons`, `_meta`, `cacheHint` and `scopeChallenge` pass through where the SDK has them for that kind: a prompt has no `annotations`, and only a resource has `cacheHint`. A misspelled field does not compile.

A handler gets its input first, then `{ context, mcp }`: `context` holds your request values and `mcp` is the SDK's own `ServerContext`. A tool without `inputSchema` and a prompt without `argsSchema` get `undefined` as input. A resource gets its `URL`.

The schemas are the SDK's `StandardSchemaWithJSON`, which zod 4 implements. TypeScript 5.9 and 7.1 infer the input, the output and the context from the literal, in any property order.

A handler may also return the SDK's `InputRequiredResult`, to ask the user and be called again.

## Decide who is offered what

```ts
export type User = { email: string; staff: boolean };

export interface RequestContext {
  tickets: Tickets;
  user?: User;
}

export interface StaffContext extends RequestContext {
  user: User;
}

export const everyone = (context: RequestContext): context is RequestContext =>
  true;

export const staff = (context: RequestContext): context is StaffContext =>
  context.user !== undefined && context.user.staff;
```

`access` is a type guard over your request context. A handler behind `staff` reads `context.user.email` without a check, because `user` is optional in `RequestContext` and required in `StaffContext`. The same handler behind `everyone` does not compile.

A primitive whose rule refuses the context is not registered on that request's server. The caller does not see it in a list, and a call, a get or a read of it gets the same bytes as for a name that never existed. `completion/complete` gives no values for a prompt the caller is not admitted to. The answer on the SDK's [issue 836](https://github.com/modelcontextprotocol/typescript-sdk/issues/836) is the same: register only that caller's tools.

The rule is required, so a primitive for everyone says so. It is synchronous: find who the caller is before `registerAll`. A plain boolean function or an async function does not compile.

`scopeChallenge` is a separate step for OAuth scopes. It keeps the tool in the list and answers a call with HTTP 403, so that the client can ask for the scope.

## Register for one request

```ts
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { Hono } from 'hono';

import { McpServerPrimitives } from '@deepagents/mcp-server';

import { verifyToken } from './auth.ts';
import { findUser, tickets } from './database.ts';
import { findTicket, openingHours, replyToTicket } from './primitives.ts';

const primitives = new McpServerPrimitives([
  findTicket,
  replyToTicket,
  openingHours,
]);

const handler = createMcpHandler(
  async ({ authInfo }) => {
    const server = new McpServer({ name: 'support', version: '1.0.0' });
    primitives.registerAll(server, { tickets, user: await findUser(authInfo) });
    return server;
  },
  { legacy: 'stateless', responseMode: 'json' },
);

export const app = new Hono();
app.all('/mcp', async (c) => {
  const authInfo = await verifyToken(c.req.raw);
  return handler.fetch(c.req.raw, { authInfo });
});
```

Build the set once, at module scope. The SDK calls the factory for each request, so each request gets a server that holds only what its caller is admitted to. The set infers `RequestContext` from its primitives. A primitive with a smaller base context joins the set. A primitive whose base context does not fit, or `registerAll` with a context that lacks a field, does not compile.

`verifyToken` is your code. The package takes a caller that the host has already verified. With `responseMode: 'json'`, the SDK drops the notifications a handler sends during a call.

A long-lived server registers once, before it connects:

```ts
const server = new McpServer({ name: 'support', version: '1.0.0' });
primitives.registerAll(server, { tickets, user });
await server.connect(transport);
```

What the caller is admitted to is then fixed for the life of the connection.

The server declares the capability of every kind the set holds, whoever the caller is, because a 2025-11-25 client keeps the capabilities of its handshake. A kind with nobody admitted answers its list with an empty list. `listChanged` is `false`, because each request has a new server and nothing sends that notice.

## Report each call

```ts
import { tracingChannel } from 'node:diagnostics_channel';

import { type McpCall, McpServerPrimitives } from '@deepagents/mcp-server';

import { logger } from './logger.ts';
import { findTicket, openingHours, replyToTicket } from './primitives.ts';

const calls = tracingChannel<McpCall, McpCall>('support:mcp');
const startedAt = new WeakMap<McpCall, number>();
calls.subscribe({
  start: (call) => {
    startedAt.set(call, performance.now());
  },
  asyncEnd: (call) => {
    const { kind, name, outcome } = call;
    const ms = performance.now() - (startedAt.get(call) ?? NaN);
    logger.info({ kind, name, outcome, ms });
  },
});

export const primitives = new McpServerPrimitives(
  [findTicket, replyToTicket, openingHours],
  { calls },
);
```

The host creates the channel and names it. Every `tools/call`, `prompts/get` and `resources/read` gives one event, with the same `call` object at `start` and at `asyncEnd`. `outcome` is absent at `start` and set at `asyncEnd`:

| Outcome          | Meaning                                                                                                                    |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `ok`             | the handler returned and the SDK sent its result                                                                           |
| `tool-error`     | the tool's handler returned `isError: true`                                                                                |
| `error`          | the handler threw                                                                                                          |
| `invalid-input`  | the SDK refused the arguments, and the handler never ran                                                                   |
| `invalid-output` | the handler returned, and the SDK refused the result                                                                       |
| `input-required` | the handler asked the user; on a 2026-07-28 client the use after the answer is a second event                              |
| `not-found`      | no primitive of that name for this caller: it does not exist, or the caller is not admitted to it. The event has no `name` |

The event never holds the input, the result, an error message, your context or the name a client sent for something that is not there. A resource's `name` is its registered name, never its URI. The channel's `error` event never fires: read `outcome` at `asyncEnd`.

Give each call a store to add your own times to it:

```ts
import { AsyncLocalStorage } from 'node:async_hooks';
import { tracingChannel } from 'node:diagnostics_channel';

import type { McpCall } from '@deepagents/mcp-server';

import { logger } from './logger.ts';

type CallTimes = { startedAt: number; databaseMs: number };
export const callTimes = new AsyncLocalStorage<CallTimes>();

const calls = tracingChannel<McpCall, CallTimes>('support:mcp');
calls.start.bindStore(callTimes, () => ({
  startedAt: performance.now(),
  databaseMs: 0,
}));
calls.subscribe({
  asyncEnd: ({ kind, name, outcome }) => {
    logger.info({ kind, name, outcome, ...callTimes.getStore() });
  },
});
```

The database code adds to `callTimes.getStore()` while a handler runs, and the subscriber reads the sum. This is a second handle on the channel `support:mcp`: Node's types fix the store type on the handle, so the handle given to `McpServerPrimitives` stays `tracingChannel<McpCall, McpCall>`.

Without `calls`, the package installs no middleware. With a channel that has no subscriber, a call costs about 0.5 µs more than on the bare SDK. With one subscriber it costs about 2.0 µs more at the median. The p95 was 9.3 µs more, and noisy: 3.2 to 11.2 µs over the 5 processes (in-memory transport, a tool that does nothing, Node 26.15.0).

## Link a tool to an MCP App view

```ts
import {
  RESOURCE_MIME_TYPE,
  RESOURCE_URI_META_KEY,
} from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';

import { McpServerResource, McpServerTool } from '@deepagents/mcp-server';

import { staff } from './access.ts';
import { ticketHtml } from './ticket-view.ts';

const resourceUri = 'ui://support/ticket.html';

export const showTicket = new McpServerTool({
  name: 'show_ticket',
  access: staff,
  inputSchema: z.object({ id: z.string() }),
  _meta: { ui: { resourceUri }, [RESOURCE_URI_META_KEY]: resourceUri },
  handler: ({ id }) => ({ content: [{ type: 'text', text: `Ticket ${id}` }] }),
});

export const ticketView = new McpServerResource({
  name: 'ticket_view',
  uri: resourceUri,
  access: staff,
  mimeType: RESOURCE_MIME_TYPE,
  handler: (uri) => ({
    contents: [
      { uri: uri.href, mimeType: RESOURCE_MIME_TYPE, text: ticketHtml },
    ],
  }),
});
```

`_meta` passes through, so the package does not depend on `@modelcontextprotocol/ext-apps`. Write both keys: with them the listing has the same bytes as the one `registerAppTool` of ext-apps 2.2.0 makes, and with `ui` alone it does not. ext-apps marks the second key, `ui/resourceUri`, as deprecated. Give the tool and its view the same rule, or a caller gets a tool whose view is not found.

## Signatures

```ts
import type {
  GetPromptResult,
  InputRequiredResult,
  McpServer,
  ReadResourceResult,
  ServerContext,
  StandardSchemaWithJSON,
  ToolResultFor,
} from '@modelcontextprotocol/server';
import type { TracingChannel } from 'node:diagnostics_channel';

/** The access rule: a type guard over the host's request context. */
export type McpAccess<Context, Admitted extends Context> = (
  context: Context,
) => context is Admitted;

/** What every handler gets beside its input: the host's values, narrowed by the rule, and the SDK's own context. */
export type McpHandlerExtra<Admitted> = {
  context: Admitted;
  mcp: ServerContext;
};

type Schema = StandardSchemaWithJSON | undefined;
type Input<S extends Schema> = S extends StandardSchemaWithJSON
  ? StandardSchemaWithJSON.InferOutput<S>
  : undefined;
type Answer<T> = T | InputRequiredResult | Promise<T | InputRequiredResult>;

// The SDK's own registration configs, without the fields the classes type themselves.
type SdkToolConfig = Omit<
  Parameters<McpServer['registerTool']>[1],
  'description' | 'inputSchema' | 'outputSchema'
>;
type SdkPromptConfig = Omit<
  Parameters<McpServer['registerPrompt']>[1],
  'description' | 'argsSchema'
>;
type SdkResourceConfig = Omit<
  Parameters<McpServer['registerResource']>[2],
  'description'
>;

export abstract class McpServerPrimitive<Context> {
  abstract readonly kind: 'tool' | 'prompt' | 'resource';
  abstract readonly name: string;
  /** Internal: the set calls it. It carries `Context`, the base context of the rule. */
  abstract readonly admit: (context: Context) => unknown;
}

export class McpServerTool<
  Context,
  Admitted extends Context,
  I extends Schema = undefined,
  O extends Schema = undefined,
> extends McpServerPrimitive<Context> {
  readonly kind: 'tool';
  readonly name: string;
  readonly admit: (context: Context) => unknown;
  constructor(
    config: SdkToolConfig & {
      name: string;
      access: McpAccess<Context, Admitted>;
      description?: string | ((context: Admitted) => string);
      inputSchema?: I;
      outputSchema?: O;
      handler: (
        input: Input<I>,
        extra: McpHandlerExtra<Admitted>,
      ) => Answer<ToolResultFor<O>>;
    },
  );
}

export class McpServerPrompt<
  Context,
  Admitted extends Context,
  A extends Schema = undefined,
> extends McpServerPrimitive<Context> {
  readonly kind: 'prompt';
  readonly name: string;
  readonly admit: (context: Context) => unknown;
  constructor(
    config: SdkPromptConfig & {
      name: string;
      access: McpAccess<Context, Admitted>;
      description?: string | ((context: Admitted) => string);
      argsSchema?: A;
      handler: (
        args: Input<A>,
        extra: McpHandlerExtra<Admitted>,
      ) => Answer<GetPromptResult>;
    },
  );
}

export class McpServerResource<
  Context,
  Admitted extends Context,
> extends McpServerPrimitive<Context> {
  readonly kind: 'resource';
  readonly name: string;
  readonly admit: (context: Context) => unknown;
  constructor(
    config: SdkResourceConfig & {
      name: string;
      uri: string;
      access: McpAccess<Context, Admitted>;
      description?: string | ((context: Admitted) => string);
      handler: (
        uri: URL,
        extra: McpHandlerExtra<Admitted>,
      ) => Answer<ReadResourceResult>;
    },
  );
}

/** One tool call, prompt get or resource read. `outcome` is absent at `start` and set before `asyncEnd`. */
export type McpCall =
  | {
      kind: 'tool';
      name: string;
      outcome?:
        | 'ok'
        | 'tool-error'
        | 'error'
        | 'invalid-input'
        | 'invalid-output'
        | 'input-required';
    }
  | {
      kind: 'prompt';
      name: string;
      outcome?:
        'ok' | 'error' | 'invalid-input' | 'invalid-output' | 'input-required';
    }
  | {
      kind: 'resource';
      name: string;
      outcome?: 'ok' | 'error' | 'invalid-output' | 'input-required';
    }
  // Not in the set for this caller. Only `not-found`, unless the host registered an item without the set.
  | {
      kind: 'tool' | 'prompt' | 'resource';
      name?: never;
      outcome?: 'not-found' | 'ok' | 'input-required';
    };

export class McpServerPrimitives<Context> {
  constructor(
    primitives: readonly McpServerPrimitive<Context>[],
    options?: { calls?: TracingChannel<McpCall, McpCall> },
  );
  /** Registers on this server what this context is admitted to. Call it once per server, before the server connects. */
  registerAll(server: McpServer, context: Context): void;
}

export class McpDuplicatePrimitiveError extends Error {}
export class McpPrimitivesAlreadyRegisteredError extends Error {}
```

`admit` is a property and not a method, because TypeScript compares a method's parameters in both directions: as a method, a set declared with too small a context would compile.

The SDK does not export its tool and prompt config types, so the package derives them from `registerTool` and `registerPrompt`. A field that a later SDK adds passes through when the SDK adds it to the overload the types are derived from. For tools and prompts that is the deprecated raw-shape overload, so each SDK bump needs a check. With the peer range `~2.6.0`, each SDK minor gets one.

## What each call does underneath

| Call                                                                                        | Underneath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new McpServerTool(config)`, `new McpServerPrompt(config)`, `new McpServerResource(config)` | Keeps the config. No I/O.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `new McpServerPrimitives(primitives, options)`                                              | Checks for duplicates: two primitives of one kind with one name, or two resources with one URI, compared as the SDK compares it (`new URL(uri).href`). A tool and a prompt may share a name. No I/O.                                                                                                                                                                                                                                                                                                                                                        |
| `primitives.registerAll(server, context)`                                                   | Runs each rule once. For each kind in the set, declares the capability with `listChanged: false`, unless the host has declared it. Calls `registerTool`, `registerPrompt` or `registerResource` for each admitted primitive, with `description(context)` already resolved. For a kind with nobody admitted, registers one placeholder and removes it, because the SDK installs a kind's list handler only on a first registration. With `calls`, adds the SDK's request middleware `server.server.use` for `tools/call`, `prompts/get` or `resources/read`. |
| a call, with `calls`                                                                        | The middleware traces the call with `tracePromise`, and the handler leaves a mark in an `AsyncLocalStorage` of the set: it returned, returned `isError`, or threw. The middleware reads the mark to name the outcome, and parses no result text. The traced promise resolves to nothing, because Node writes a traced promise's result and error on the event. Without a subscriber the middleware calls the SDK at once.                                                                                                                                   |

## Errors

| Error                                                                              | When                                                                                                                                              | What the caller does                                               |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `McpDuplicatePrimitiveError`                                                       | `new McpServerPrimitives`: two primitives of one kind share a name, or two resources share a URI                                                  | rename one; it fails when the module loads, before any request     |
| `McpPrimitivesAlreadyRegisteredError`                                              | `registerAll` on a server that already had a `registerAll`, of this set or another (not probed, see [Open](#open))                                | build one set of all primitives, and a new server for each request |
| your rule's own error                                                              | a rule throws in `registerAll`; the package does not catch it. Over `createMcpHandler` the client gets HTTP 500 and `onerror` gets the same error | fix the rule: it returns `false` for a caller it refuses           |
| the SDK's `SdkError`, "Cannot register capabilities after connecting to transport" | `registerAll` after `server.connect`                                                                                                              | register first, then connect                                       |

An error a handler throws is not the package's. Its message reaches the client word for word, as the SDK sends it: in the tool result with `isError`, or in the JSON-RPC error of a prompt or a resource. Catch what the client must not read. The Go SDK does the same; the C# SDK, Effect and langfuse mask the message ([ADR 0007](./docs/adr/0007-the-package-adds-no-error-class-hook-or-masking-for-handler-errors.md)).

## What the package does not do

- **It does not see a call the SDK refuses before the middleware.** A `scopeChallenge` 403, a rule that throws and a server factory that throws give no event.
- **It does not name what it did not register.** An item registered on the server without the set gives an event with no `name`: `ok` when the item answers, and `not-found` when it fails. Register every item through the set.
- **It does not guard a subscriber.** A subscriber that throws ends the process, as Node does for every `diagnostics_channel`.
- **It does not set list cache hints.** The SDK's default (`ttlMs: 0`, `cacheScope: 'private'`) is safe for a list that differs by caller. With a positive `ttlMs`, even a private list outlived a change of token.
- **It does not hide that completions exist.** The server declares the `completions` capability only when an admitted prompt has a completer, so that capability differs by caller.
- **It does not split every outcome.** A handler that asks for input from a client without that capability reads `invalid-output`. A read of an invalid URI reads `not-found`. A malformed prompt or resource result reads `ok`, because the SDK sends it unchecked.

## Dependencies

- Peer: `@modelcontextprotocol/server` `~2.6.0`, so 2.6.x only. The host builds the `McpServer` and passes it in, and two copies of the SDK would be two `McpServer` types. The range is proposed for the owner's ruling, because a host sees it. The call event needs the SDK's `use`, which the SDK marks "Experimental: may change in a minor release while the extensions SEPs settle". A host that moves to a new SDK minor then sees npm's peer conflict at install, before a `registerAll` that throws or events that stop. npm 12.2.3 reports it as a warning and still installs. The cost: each SDK minor needs a release of this package, after its tests pass on that minor ([ADR 0006](./docs/adr/0006-calls-are-traced-on-a-tracingchannel-the-host-creates-from-the-sdks-request-middleware.md)).
- Runtime: nothing else. `node:async_hooks` and `node:diagnostics_channel` are built in. The package has no zod, clock, environment variable or console output.
- The direction rule: the package has the Nx tag `scope:gap` and never imports an agent engine. `@deepagents/agent/mcp` is the other side, the client.

## Decisions

| ADR                                                                                                                                | Decision                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [0001](./docs/adr/0001-the-package-is-built-at-strike-two-by-the-owners-ruling-and-no-package-here-calls-it.md)                    | [the package is built at strike two by the owner's ruling and no package here calls it](./docs/adr/0001-the-package-is-built-at-strike-two-by-the-owners-ruling-and-no-package-here-calls-it.md)                                        |
| [0002](./docs/adr/0002-the-package-is-a-layer-over-modelcontextprotocol-server-and-passes-the-sdks-registration-config-through.md) | [the package is a layer over @modelcontextprotocol/server and passes the SDK's registration config through](./docs/adr/0002-the-package-is-a-layer-over-modelcontextprotocol-server-and-passes-the-sdks-registration-config-through.md) |
| [0003](./docs/adr/0003-a-primitive-is-a-class-value-with-the-handler-inside-named-as-dotnet-names-it.md)                           | [a primitive is a class value with the handler inside, named as .NET names it](./docs/adr/0003-a-primitive-is-a-class-value-with-the-handler-inside-named-as-dotnet-names-it.md)                                                        |
| [0004](./docs/adr/0004-access-is-a-required-type-guard-and-a-primitive-the-caller-is-not-admitted-to-is-not-registered.md)         | [access is a required type guard and a primitive the caller is not admitted to is not registered](./docs/adr/0004-access-is-a-required-type-guard-and-a-primitive-the-caller-is-not-admitted-to-is-not-registered.md)                   |
| [0005](./docs/adr/0005-the-set-registers-once-per-server-and-refuses-duplicates.md)                                                | [the set registers once per server and refuses duplicates](./docs/adr/0005-the-set-registers-once-per-server-and-refuses-duplicates.md)                                                                                                 |
| [0006](./docs/adr/0006-calls-are-traced-on-a-tracingchannel-the-host-creates-from-the-sdks-request-middleware.md)                  | [calls are traced on a TracingChannel the host creates, from the SDK's request middleware](./docs/adr/0006-calls-are-traced-on-a-tracingchannel-the-host-creates-from-the-sdks-request-middleware.md)                                   |
| [0007](./docs/adr/0007-the-package-adds-no-error-class-hook-or-masking-for-handler-errors.md)                                      | [the package adds no error class, hook or masking for handler errors](./docs/adr/0007-the-package-adds-no-error-class-hook-or-masking-for-handler-errors.md)                                                                            |

## Open

| Question                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | The probe that settles it                                                                                                 | Result  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------- |
| Does the design hold over stdio? The in-memory transport stood for a long-lived connection.                                                                                                                                                                                                                                                                                                                                                                                                                                      | Run the outcome cases of every kind over the SDK's `StdioServerTransport`.                                                | not run |
| Does one set per server hold? The prototype has no guard: two sets on one server each saw every call, and each call gave a second event with no name.                                                                                                                                                                                                                                                                                                                                                                            | A second `registerAll` on one server throws `McpPrimitivesAlreadyRegisteredError`; two servers in one process still work. | not run |
| Does `server.server.use` stay? SDK 2.6.0 marks it "Experimental: may change in a minor release while the extensions SEPs settle". So the proposed peer range is `~2.6.0`, for the owner's ruling, and each SDK minor needs a release of this package. [Pull request 3427](https://github.com/modelcontextprotocol/typescript-sdk/pull/3427), open on 2026-12-24, adds `useIncoming` and deprecates `use`, which keeps working there. One internal function holds the call to it, so a rename is a one-line change and a release. | `gh pr view 3427 -R modelcontextprotocol/typescript-sdk`: whether it merges, and in which release.                        | not run |
| What do Claude's clients do with a list that has a positive `ttlMs`?                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Read the request log of a test server with a 60 s hint.                                                                   | not run |
| Does `tool-error` stay with tools? The SDK's types let a prompt or resource handler return an extra `isError`, and the prototype reported it as `tool-error`, which `McpCall` does not have for those kinds.                                                                                                                                                                                                                                                                                                                     | In the built package, a prompt and a resource whose handler returns `isError: true` report `ok`.                          | not run |

## The same concepts in other systems

| System            | Their word                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Ours                                                                           |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| C# SDK            | [`McpServerTool`](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/src/ModelContextProtocol.Core/Server/McpServerTool.cs#L185), [`McpServerPrompt`](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/src/ModelContextProtocol.Core/Server/McpServerPrompt.cs#L176), [`McpServerResource`](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/src/ModelContextProtocol.Core/Server/McpServerResource.cs#L211); [`WithTools`](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/src/ModelContextProtocol/McpServerBuilderExtensions.cs#L108); [`[Authorize]`](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/src/ModelContextProtocol.AspNetCore/AuthorizationFilterSetup.cs#L96) with `AddAuthorizationFilters`; [request filters](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/docs/concepts/filters.md#L411) | the three classes, same names; `McpServerPrimitives`; `access`; `calls`        |
| Go SDK (official) | [`AddTool`](https://github.com/modelcontextprotocol/go-sdk/blob/efaaa89e081427590ed1b6bb085666495a83c148/mcp/server.go#L631); [`getServer func(*http.Request)`](https://github.com/modelcontextprotocol/go-sdk/blob/efaaa89e081427590ed1b6bb085666495a83c148/mcp/streamable.go#L288); [`AddReceivingMiddleware`](https://github.com/modelcontextprotocol/go-sdk/blob/efaaa89e081427590ed1b6bb085666495a83c148/mcp/server.go#L2149)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `McpServerTool`; the factory of `createMcpHandler` with `registerAll`; `calls` |
| mcp-go            | [`ServerTool`](https://github.com/mark3labs/mcp-go/blob/47bf7a57871699750e84531d1e30dc5074693fbe/server/server.go#L110); [`AddTools`](https://github.com/mark3labs/mcp-go/blob/47bf7a57871699750e84531d1e30dc5074693fbe/server/server.go#L1174); [`WithToolFilter`](https://github.com/mark3labs/mcp-go/blob/47bf7a57871699750e84531d1e30dc5074693fbe/server/server.go#L96); [`Hooks`](https://github.com/mark3labs/mcp-go/blob/47bf7a57871699750e84531d1e30dc5074693fbe/server/hooks.go#L29)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `McpServerTool`; `registerAll`; `access`; `calls`                              |
| GitHub MCP server | [`Inventory.RegisterAll(ctx, server, deps)`](https://github.com/github/github-mcp-server/blob/abadc771cdadacb4de16dc59dd8faf748ee82ab6/pkg/inventory/registry.go#L341)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `McpServerPrimitives.registerAll(server, context)`                             |
| nitro-mcp-toolkit | [`defineMcpTool`](https://github.com/nuxt-modules/mcp-toolkit/blob/3b42aad3a795b911f16c7069163c3151b0c64974/packages/nitro-mcp-toolkit/src/runtime/tool.ts#L173); [observers](https://github.com/nuxt-modules/mcp-toolkit/blob/3b42aad3a795b911f16c7069163c3151b0c64974/packages/nitro-mcp-toolkit/src/runtime/observe.ts#L277)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `McpServerTool`; `calls`                                                       |
| tmcp              | [`defineTool(options, execute)`](https://github.com/paoloricciuti/tmcp/blob/44fe3378beb448191baf45d22082efc5d282f16a/packages/tmcp/src/tool.js#L1), with `enabled`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `McpServerTool`; `access`, which also refuses the call                         |
| xmcp              | [`authorize(ctx, component, operation)`](https://github.com/basementstudio/xmcp/blob/8dda944f7a93bdca9c266534f8b0231effa5e3d9/packages/xmcp/src/types/mcp-middleware.ts#L138), one predicate for the app                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `access`, one rule on each primitive                                           |
| Effect            | [`Tool.make`](https://github.com/Effect-TS/effect/blob/dae59779ac627a6c5ba76f1f6e9a5977d52aa2ac/packages/effect/src/ai/Tool.ts#L1583); [`McpServer.visibility`](https://github.com/Effect-TS/effect/blob/dae59779ac627a6c5ba76f1f6e9a5977d52aa2ac/packages/effect/src/ai/McpServer.ts#L631)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `McpServerTool`, with the handler inside; `access`                             |
| tRPC              | [`initTRPC.context<T>()`](https://github.com/trpc/trpc/blob/cc244082da130563811707d8d3bd0bbfef1c99dd/packages/server/src/unstable-core-do-not-import/initTRPC.ts#L141), the context typed once; [middleware that narrows it](https://trpc.io/docs/server/authorization)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | the request context; the admitted context of `access`                          |
| AI SDK            | [`tool()`](https://github.com/vercel/ai/blob/d772fe3868e9822eab3fe91aacef2b34a050f0d4/packages/provider-utils/src/types/tool.ts#L380); [`options.context`](https://github.com/vercel/ai/blob/d772fe3868e9822eab3fe91aacef2b34a050f0d4/packages/provider-utils/src/types/tool-execute-function.ts#L38)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `McpServerTool`; `context` in the handler's second argument                    |

## Why not an npm package

| Package                              | Why it fails                                                                                                                                                     |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@modelcontextprotocol/server` 2.6.0 | It is the base, not the layer: no definition value, no typed request values, no rule for all three kinds, and its middleware cannot tell a throw from `isError`. |
| `tmcp` 1.20.1                        | `enabled` hides an item from the lists only: a caller without the role still ran the hidden tool (probed). It has its own protocol code, not the SDK.            |
| `fastmcp` 4.30.42                    | `canAccess` gates tools only; the prompt and the resource stayed open (probed). It is on SDK v1.                                                                 |
| `xmcp` 1.17.0                        | It needs its own compiler and file routing, and sends usage telemetry by default. Its rule does hide and refuse all three kinds (probed).                        |
| `effect` 4.2.2 (`effect/ai`)         | Every handler becomes an Effect, and the module is marked unstable.                                                                                              |
| `mcp-handler` 2.6.0                  | Its initializer gets only the server, so the request context is lost.                                                                                            |
| `@hono/mcp` 0.4.2                    | Transport and auth for SDK v1 only, so no 2026-07-28 clients.                                                                                                    |
| `mcp-use` 2.14.0                     | It owns the Hono app and brings a CLI and an inspector. Access is middleware written by hand, for the list and the call apart.                                   |
| `@mastra/mcp` 2.13.2                 | It needs `@mastra/core`, and its access check covers tools.                                                                                                      |
| `@rekog/mcp-nest` 2.4.0              | NestJS only.                                                                                                                                                     |
| `agents` 0.38.1 (Cloudflare)         | Its `createMcpHandler` is the SDK's factory with a Worker signature: no definition value, no access rule, no call event.                                         |
| `@cyanheads/mcp-ts-core` 0.13.27     | It takes over the process, logging and storage.                                                                                                                  |
| `nitro-mcp-toolkit` 0.5.0            | Its handlers take an H3 event, and it depends on `h3` (read, not run).                                                                                           |
| Node                                 | It has nothing: a search of the built-in modules' exports on Node 26.15.0 found no MCP or JSON-RPC.                                                              |

## Who uses what

No consumer yet: the owner ruled on 2026-12-24 that no consumer moves until the framework here is finished.

| Consumer                                                                  | Uses                                                        |
| ------------------------------------------------------------------------- | ----------------------------------------------------------- |
| planned, on the owner's word: the origin, an MCP server in a private repo | the three classes, `access`, `McpServerPrimitives`, `calls` |
