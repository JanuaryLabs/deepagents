# @deepagents/mcp-server

> **Design ruled on 2026-12-24 (#10096).** The code lives in this package. The decisions are in [docs/adr](./docs/adr).

Define the tools, prompts and resources of an MCP server as values, decide who is offered each one, and report each handler run. The package is a layer over the official SDK, [`@modelcontextprotocol/server`](https://github.com/modelcontextprotocol/typescript-sdk) 2.6.0, and adds four things the SDK lacks: a primitive as a value at module scope, typed request values in the handler, one access rule for all three kinds, and one report for each handler run. The subpath [`@deepagents/mcp-server/opentelemetry`](#see-who-called-on-every-span) also puts who called, and what a tool call was given and returned, on the SDK's OpenTelemetry spans.

The SDK keeps everything it already does: serving over HTTP (`createMcpHandler`), a server for each request, both protocol eras, input and output validation, MCP Apps, OpenTelemetry spans and skills. Your code calls the SDK for these directly.

A behavior stated here as a fact was probed on SDK 2.6.0 with a prototype of this design. What was not probed is in [Open](#open).

## Scope

| Now (first release)                                                                           | Later                                                                                                                               | Never                                                                                                                                                           |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `McpServerTool`, `McpServerPrompt` (with `argsSchema`), `McpServerResource` (a fixed URI)     | `McpServerResourceTemplate`: a URI template passes variables to its handler, so it needs its own handler shape and so its own class | Token verification and OAuth metadata: at a third consumer they go to a zukhruf package (#8603, #8604)                                                          |
| `access`: a required type guard on every primitive                                            | A `run` hook that lets an observer wrap the handler in its own context (nitro-mcp-toolkit has one)                                  | HTTP hosting: the SDK's `createMcpHandler` owns it                                                                                                              |
| `McpServerPrimitives` and `registerAll(server, context)`                                      | A `cancelled` outcome                                                                                                               | Result helpers: the SDK writes the JSON text itself when a tool declares `outputSchema`                                                                         |
| Observers: one report for each handler run                                                    | Routing an error the SDK caught to its own request, around `createMcpHandler`                                                       | An error class, an error hook or masking for handler errors ([ADR 0007](./docs/adr/0007-the-package-adds-no-error-class-hook-or-masking-for-handler-errors.md)) |
| `McpDuplicatePrimitiveError`, `McpObserverFailedWarning`                                      |                                                                                                                                     | Protocol-level events and spans: the SDK's `openTelemetry` and request middleware own them                                                                      |
| `./opentelemetry`: facts about the caller, and the content of a tool call, on the SDK's spans |                                                                                                                                     | Skill files as prompts: the SDK's `ext/skills` owns skills                                                                                                      |
|                                                                                               |                                                                                                                                     | Ranked audiences (`everyone < staff < admin`): the host writes its own guards                                                                                   |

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

export const everyone = (
  _context: RequestContext,
): _context is RequestContext => true;

export const staff = (context: RequestContext): context is StaffContext =>
  context.user !== undefined && context.user.staff;
```

`access` is a type guard over your request context. A handler behind `staff` reads `context.user.email` without a check, because `user` is optional in `RequestContext` and required in `StaffContext`. The same handler behind `everyone` does not compile.

A primitive whose rule refuses the context is not registered on that request's server. The caller does not see it in a list, and a call, a get or a read of it gets the same bytes as for a name that never existed. `completion/complete` for a prompt the caller is not admitted to gives an error and no values, as for a prompt that never existed. The answer on the SDK's [issue 836](https://github.com/modelcontextprotocol/typescript-sdk/issues/836) is the same: register only that caller's tools.

The rule is required, so a primitive for everyone says so. It is synchronous: find who the caller is before `registerAll`. A plain boolean function or an async function does not compile.

`scopeChallenge` is a separate step for OAuth scopes. It keeps the tool in the list and answers a call with HTTP 403, so that the client can ask for the scope. Only the SDK's HTTP transport checks it: on another transport the handler runs. Use `access` for what must never run.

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

A long-lived server registers before it connects:

```ts
const server = new McpServer({ name: 'support', version: '1.0.0' });
primitives.registerAll(server, { tickets, user });
await server.connect(transport);
```

What the caller is admitted to is then fixed for the life of the connection.

The server declares the capability of every kind the set holds, whoever the caller is, because a 2025-11-25 client keeps the capabilities of its handshake. A kind with nobody admitted answers its list with an empty list. `listChanged` is `false`, because each request has a new server and nothing sends that notice.

## Report each handler run

```ts
import { type McpObserver, McpServerPrimitives } from '@deepagents/mcp-server';

import { logger } from './logger.ts';
import { findTicket, openingHours, replyToTicket } from './primitives.ts';

const logRun: McpObserver =
  ({ kind, name }) =>
  ({ outcome, durationMs }) => {
    logger.info({ kind, name, outcome, durationMs });
  };

export const primitives = new McpServerPrimitives(
  [findTicket, replyToTicket, openingHours],
  { observe: { clock: globalThis, observers: [logRun] } },
);
```

An observer is a function you give the set. The package calls it when a handler is about to run, and calls the function it returns when the handler has settled. The observer itself is synchronous. The function it returns may be asynchronous, and the client does not wait for it:

| Outcome          | Meaning                                                                          |
| ---------------- | -------------------------------------------------------------------------------- |
| `success`        | the handler returned                                                             |
| `tool_error`     | a tool's handler returned `isError: true`                                        |
| `input_required` | the handler asked the user; the run after the answer is reported as a second one |
| `error`          | the handler threw; `error` is the thrown value                                   |

`durationMs` is the time of the handler alone, read from the clock you pass: `globalThis` in production, a fake clock in a test. An observer gets the registered name, and for a resource never its URI. For a tool or a prompt it also gets `input`, what the handler is called with after the schema parsed it. Every end but `error` has `result`, the value the handler returned. An observer never gets your context.

The thrown value is there for your log. The SDK itself keeps only its message:

```ts
import type { McpObserver } from '@deepagents/mcp-server';

import { logger } from './logger.ts';

export const logThrown: McpObserver =
  ({ kind, name }) =>
  (end) => {
    if (end.outcome === 'error') {
      logger.error({ kind, name, error: end.error });
    }
  };
```

It is the same object that the SDK reads next, so do not change it: a new `message` on it is what the client gets. The same holds for `input` and `result`, which the handler and the SDK use. Nothing an observer returns or throws reaches the client.

Every observer of a run gets the same operation and the same end, so their fields are `readonly`.

An observer that fails does not fail the call. When it throws, or the promise its end function returns rejects, the client still gets the handler's own result or error, and the other observers still get their start and their end. An asynchronous observer does not compile. From a host without types its promise is not used as the end function: the observer gets no end, and the warning has what the promise rejected with, or a `TypeError` when it fulfilled. The package emits each failure as a Node process warning:

```ts
import { McpObserverFailedWarning } from '@deepagents/mcp-server';

import { logger } from './logger.ts';

process.on('warning', (warning) => {
  if (warning instanceof McpObserverFailedWarning) {
    logger.error({ operation: warning.detail, error: warning.cause });
  }
});
```

An observer sees what your handler did, not what the client got:

| Case                                                                      | The observer gets | The SDK's spans | The SDK's `use` for that method |
| ------------------------------------------------------------------------- | ----------------- | --------------- | ------------------------------- |
| a tool's input, refused by its schema                                     | nothing           | `tool_error`    | a result with `isError`         |
| a prompt's arguments, refused by its schema                               | nothing           | code -32602     | throws -32602                   |
| an unknown name, or one the caller is not admitted to                     | nothing           | code -32602     | throws -32602                   |
| a tool's result, refused by its `outputSchema` after the handler returned | `success`         | `tool_error`    | a result with `isError`         |
| a `scopeChallenge` that answers HTTP 403                                  | nothing           | nothing         | nothing                         |

For all but the last case, the SDK has two seams of its own, which this package does not call. The HTTP 403 shows only in the response of `handler.fetch`.

```ts
import { McpServer } from '@modelcontextprotocol/server';

import { logger } from './logger.ts';

export const server = new McpServer(
  { name: 'support', version: '1.0.0' },
  { openTelemetry: true },
);

server.server.use('tools/call', async (request, ctx, next) => {
  try {
    const result = await next(request, ctx);
    const failed = 'isError' in result && result.isError === true;
    logger.info({ method: request.method, failed });
    return result;
  } catch (error) {
    logger.error({ method: request.method, error });
    throw error;
  }
});
```

`openTelemetry: true` writes spans, once your application registers an OpenTelemetry SDK. They record resource URIs and carry no server name. The SDK marks `use` experimental. Neither can tell a tool that threw from one that returned `isError`; an observer can.

Without `observe`, a handler is wrapped only to pass it `{ context, mcp }`. A wrap with a listener measured about 0.25 µs over a bare call at the median (range 0.22 to 0.27 over 9 processes; Node 26.15.0, SDK 2.6.0, in-memory transport, a tool that does nothing). The listener only counted: the two clock reads and your own log write are not in that number ([ADR 0006](./docs/adr/0006-each-handler-run-is-reported-to-observers-the-host-gives-the-set.md)).

## See who called on every span

```ts
import {
  CallerPropagator,
  CallerSpanProcessor,
  withCaller,
} from '@deepagents/mcp-server/opentelemetry';
```

The SDK's spans say which tool ran, not who called it. This subpath puts the user, the conversation and the id of the tool call on them and on the spans below them. It makes no span of its own ([ADR 0008](./docs/adr/0008-the-package-labels-the-sdks-spans-with-facts-about-the-caller-and-makes-none-itself.md)). Its [README](./src/opentelemetry/README.md) has the setup and what each client sends; the [recipe](./src/opentelemetry/docs/recipes/see-who-called-on-every-span.md) is a program to run.

### Record the input and the output of each tool call

```ts
import { McpServerPrimitives } from '@deepagents/mcp-server';
import { recordToolCalls } from '@deepagents/mcp-server/opentelemetry';

import { findTicket } from './primitives.ts';

export const primitives = new McpServerPrimitives([findTicket], {
  observe: { clock: globalThis, observers: [recordToolCalls] },
});
```

This observer writes both on the SDK's span of the call. Inputs and outputs can hold private data, and they go wherever your spans go. To record nothing, leave it out ([ADR 0009](./docs/adr/0009-the-content-of-a-tool-call-is-recorded-by-an-observer-the-host-installs.md)).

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
import type { Clock } from '@zukhruf/async';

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
// Type arguments that name a schema make its field required.
type RequiredSchema<
  Field extends string,
  S extends Schema,
> = undefined extends S ? unknown : Record<Field, S>;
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

/** Puts what the set adds around a handler: the reports to its observers, or nothing. Not exported. */
type HandlerWrap = <Args extends unknown[], Result>(
  handler: (...args: Args) => Result | Promise<Result>,
) => (...args: Args) => Result | Promise<Result>;

/** Puts one admitted primitive on the server of one request, with its handler in the wrap. Not exported. */
type McpRegistration = (server: McpServer, wrap: HandlerWrap) => void;

export abstract class McpServerPrimitive<Context> {
  abstract readonly kind: 'tool' | 'prompt' | 'resource';
  abstract readonly name: string;
  /** Internal: the set calls it. It gives the registration only when the rule admits the context. */
  abstract readonly admit: (context: Context) => McpRegistration | undefined;
  /** Internal: the server capability that offers this kind. */
  abstract readonly capability: 'tools' | 'prompts' | 'resources';
  /** Internal: registers a primitive of this kind and removes it at once, so that a kind with nobody admitted answers an empty list. */
  abstract registerPlaceholder(server: McpServer): void;
}

export class McpServerTool<
  Context,
  Admitted extends Context,
  I extends Schema = undefined,
  O extends Schema = undefined,
> extends McpServerPrimitive<Context> {
  readonly kind: 'tool';
  readonly name: string;
  readonly admit: (context: Context) => McpRegistration | undefined;
  readonly capability: 'tools';
  registerPlaceholder(server: McpServer): void;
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
    } & RequiredSchema<'inputSchema', I> &
      RequiredSchema<'outputSchema', O>,
  );
}

export class McpServerPrompt<
  Context,
  Admitted extends Context,
  A extends Schema = undefined,
> extends McpServerPrimitive<Context> {
  readonly kind: 'prompt';
  readonly name: string;
  readonly admit: (context: Context) => McpRegistration | undefined;
  readonly capability: 'prompts';
  registerPlaceholder(server: McpServer): void;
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
    } & RequiredSchema<'argsSchema', A>,
  );
}

export class McpServerResource<
  Context,
  Admitted extends Context,
> extends McpServerPrimitive<Context> {
  readonly kind: 'resource';
  readonly name: string;
  /** The URI a client reads it at. */
  readonly uri: string;
  readonly admit: (context: Context) => McpRegistration | undefined;
  readonly capability: 'resources';
  registerPlaceholder(server: McpServer): void;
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

/** One run of a handler. `input` is what the handler is called with, after the schema parsed it, and `undefined` without a schema. */
export type McpOperation =
  | {
      readonly kind: 'tool' | 'prompt';
      readonly name: string;
      readonly input: unknown;
    }
  | { readonly kind: 'resource'; readonly name: string };

export type McpOperationEnd =
  | {
      readonly outcome: 'success' | 'tool_error' | 'input_required';
      readonly result: unknown;
      readonly durationMs: number;
    }
  | {
      readonly outcome: 'error';
      readonly error: unknown;
      readonly durationMs: number;
    };

/** Called when a handler is about to run; the function it returns is called when the handler has settled. The first call is synchronous. The returned function may be asynchronous, and nothing waits for it. */
export type McpObserver = (
  operation: McpOperation,
) => (end: McpOperationEnd) => void | Promise<void>;

export class McpServerPrimitives<in Context> {
  constructor(
    primitives: readonly McpServerPrimitive<Context>[],
    options?: {
      observe?: {
        clock: Pick<Clock, 'performance'>;
        observers: readonly McpObserver[];
      };
    },
  );
  /** Registers on this server what this context is admitted to. Call it before the server connects. */
  registerAll(server: McpServer, context: Context): void;
}

export class McpDuplicatePrimitiveError extends Error {}

/** An observer failed, and the call went on without it. The package emits it with `process.emitWarning`; `cause` is what the observer threw. */
export class McpObserverFailedWarning extends Error {
  readonly code: 'DEEPAGENTS_MCP_SERVER_OBSERVER_FAILED';
  /** The kind and the name, such as `tool: find_ticket`. */
  readonly detail: string;
  constructor(failure: unknown, operation: Pick<McpOperation, 'kind' | 'name'>);
}
```

`admit` is a property and not a method, because TypeScript compares a method's parameters in both directions: as a method, a set declared with too small a context would compile. `McpServerPrimitives` says `in Context` for the same reason, because its `registerAll` is a method: a set passed where a smaller context is expected does not compile.

The SDK does not export its tool and prompt config types, so the package derives them from `registerTool` and `registerPrompt`. A field that a later SDK adds passes through when the SDK adds it to the overload the types are derived from. For tools and prompts that is the deprecated raw-shape overload, so each SDK bump in this repo needs a check.

## What each call does underneath

| Call                                                                                        | Underneath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new McpServerTool(config)`, `new McpServerPrompt(config)`, `new McpServerResource(config)` | Keeps the config. No I/O.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `new McpServerPrimitives(primitives, options)`                                              | Checks for duplicates: two primitives of one kind with one name, or two resources with one URI, compared as the SDK compares it (`new URL(uri).href`). A URI that is not a URL throws. A tool and a prompt may share a name. No I/O.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `primitives.registerAll(server, context)`                                                   | Runs each rule once. For each kind in the set, declares the capability with `listChanged: false`, unless the server already has it. Calls `registerTool`, `registerPrompt` or `registerResource` for each admitted primitive, with `description(context)` already resolved. For a kind with nobody admitted, registers one placeholder and removes it, because the SDK installs a kind's list handler only on a first registration. With `observe`, each handler it registers is wrapped.                                                                                                                                                                                       |
| a handler run, with `observe`                                                               | Calls each observer with the kind, the name and, for a tool or a prompt, the input, in the order of the list. Reads `clock.performance.now()`, runs the handler, reads the clock again, and calls each returned function with the outcome and the result or the thrown value. Then it returns the handler's result, or throws what the handler threw. What an observer throws, or its end function's promise rejects with, or a `TypeError` for an observer that returned a promise that fulfilled, goes to `process.emitWarning` as an `McpObserverFailedWarning`. `input_required` is read with the SDK's `isInputRequiredResult`. No SDK middleware, no `AsyncLocalStorage`. |

## Errors

| Error                                                                              | When                                                                                                                                                                                                                                               | What the caller does                                                                                                                                                                                |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `McpDuplicatePrimitiveError`                                                       | `new McpServerPrimitives`: two primitives of one kind share a name, or two resources share a URI                                                                                                                                                   | rename one, or change its URI: the message has the shared name, or both resources with each URI as written and the form in which they are equal. It fails when the module loads, before any request |
| Node's `TypeError`, "Invalid URL" (`ERR_INVALID_URL`)                              | `new McpServerPrimitives`: the `uri` of a resource is not a URL. The SDK alone accepts it, and no client can then read it                                                                                                                          | write a full URI with its scheme; it fails when the module loads                                                                                                                                    |
| the SDK's `Error`, "Tool find_ticket is already registered"                        | `registerAll` on a server that already has a tool or prompt of that name, or a resource of that URI ("Resource x://1 is already registered"), from this set, another set or the host. The package does not catch it                                | build a new server for each request; give two sets different tool and prompt names, and different resource URIs                                                                                     |
| your rule's or your description function's own error                               | a rule or a `description` function throws in `registerAll`; the package does not catch it, so the whole `registerAll` fails for that caller, not one primitive. Over `createMcpHandler` the client gets HTTP 500 and `onerror` gets the same error | fix the function: a rule returns `false` for a caller it refuses                                                                                                                                    |
| the SDK's `SdkError`, "Cannot register capabilities after connecting to transport" | `registerAll` after `server.connect`, when the set holds a kind the server has not declared                                                                                                                                                        | register first, then connect                                                                                                                                                                        |
| `McpObserverFailedWarning`, a process warning and never thrown                     | an observer throws, returns a promise instead of an end function, or its end function returns a promise that rejects. One warning for each failure; the call goes on unchanged                                                                     | listen with `process.on('warning', …)` and fix the observer; without a listener Node prints it to stderr                                                                                            |

An error a handler throws is not the package's. Its message reaches the client word for word, as the SDK sends it: in the tool result with `isError`, or in the JSON-RPC error of a prompt or a resource. The exception is a tool that throws the SDK's `ProtocolError` with the code `UrlElicitationRequired` or, on 2026-07-28, `MissingRequiredClientCapability`: it stays a JSON-RPC error, and on 2026-07-28 the SDK writes its own text for the first. A thrown string reaches the client from a tool only: for a prompt or a resource the SDK answers "Internal error". Catch what the client must not read. An observer gets the thrown value for your log. Nothing it returns or throws reaches the client; only a change to the thrown error object does, so do not change it. The Go SDK does the same; the C# SDK, Effect and langfuse mask the message ([ADR 0007](./docs/adr/0007-the-package-adds-no-error-class-hook-or-masking-for-handler-errors.md)).

## What the package does not do

- **It does not see a call the SDK answers without the handler.** Refused input, an unknown name, a name the caller is not admitted to and a `scopeChallenge` 403 give no report. The SDK's own seams show all but the 403 ([Report each handler run](#report-each-handler-run)).
- **It does not check what the SDK did with a result.** A result the SDK refuses after the handler returned reads `success`. So does a malformed prompt or resource result, which the SDK sends unchecked. A handler that asks for input from a client without that capability reads `input_required`, and the client gets an error.
- **It does not see what it did not register.** An item registered on the server without the set gives no report. Register every item through the set.
- **It does not protect the input, the result or the thrown error from an observer.** An observer gets the objects that the handler and the SDK use, not copies. One that changes the `message` of an error changes what the client reads.
- **It does not log a failing observer.** It has no logger and writes nothing to the console. It emits an `McpObserverFailedWarning`, which Node prints to stderr unless the process runs with `--no-warnings`.
- **It does not wait for an observer.** When an end function returns a promise, the client has its answer first. A rejection is still caught and becomes the same warning.
- **It does not know that a client cancelled.** The report says what the handler did: a handler that rejects when `mcp.mcpReq.signal` aborts reads `error`.
- **It does not refuse a late `registerAll`.** On a connected server that already declares the set's kinds, the SDK accepts it and sends `list_changed` notices, although the capability says `listChanged: false`. Register before you connect.
- **It does not set list cache hints.** The SDK's default (`ttlMs: 0`, `cacheScope: 'private'`) is safe for a list that differs by caller. With a positive `ttlMs`, even a private list outlived a change of token.
- **It does not hide that completions exist.** The server declares the `completions` capability only when an admitted prompt has a completer, so that capability differs by caller.

## Dependencies

- Peer: `@modelcontextprotocol/server` `^2.6.0`. The host builds the `McpServer` and passes it in, and two copies of the SDK would be two `McpServer` types. The package calls no API that the SDK marks experimental.
- Optional peer: `@opentelemetry/api` `^1.10.0`, for `@deepagents/mcp-server/opentelemetry` alone. The main entry does not import it; the SDK does, as a dependency of its own.
- Runtime: `@zukhruf/async` (`Clock`, the type of `observe.clock`; [ADR 0002](./docs/adr/0002-the-package-is-a-layer-over-modelcontextprotocol-server-and-passes-the-sdks-registration-config-through.md)). It is a type only, and a dependency because the package's published types name it.
- The package has no zod, environment variable or console output (a failing observer is a Node process warning), and no clock of its own: it reads the one you pass with `observe`.
- The direction rule: the package has the Nx tag `scope:gap` and never imports an agent engine. `@deepagents/agent/mcp` is the other side, the client.

## Decisions

| ADR                                                                                                                                | Decision                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [0001](./docs/adr/0001-the-package-is-built-at-strike-two-by-the-owners-ruling-and-no-package-here-calls-it.md)                    | [the package is built at strike two by the owner's ruling and no package here calls it](./docs/adr/0001-the-package-is-built-at-strike-two-by-the-owners-ruling-and-no-package-here-calls-it.md)                                        |
| [0002](./docs/adr/0002-the-package-is-a-layer-over-modelcontextprotocol-server-and-passes-the-sdks-registration-config-through.md) | [the package is a layer over @modelcontextprotocol/server and passes the SDK's registration config through](./docs/adr/0002-the-package-is-a-layer-over-modelcontextprotocol-server-and-passes-the-sdks-registration-config-through.md) |
| [0003](./docs/adr/0003-a-primitive-is-a-class-value-with-the-handler-inside-named-as-dotnet-names-it.md)                           | [a primitive is a class value with the handler inside, named as .NET names it](./docs/adr/0003-a-primitive-is-a-class-value-with-the-handler-inside-named-as-dotnet-names-it.md)                                                        |
| [0004](./docs/adr/0004-access-is-a-required-type-guard-and-a-primitive-the-caller-is-not-admitted-to-is-not-registered.md)         | [access is a required type guard and a primitive the caller is not admitted to is not registered](./docs/adr/0004-access-is-a-required-type-guard-and-a-primitive-the-caller-is-not-admitted-to-is-not-registered.md)                   |
| [0005](./docs/adr/0005-the-set-registers-what-the-caller-is-admitted-to-and-refuses-duplicates.md)                                 | [the set registers what the caller is admitted to and refuses duplicates](./docs/adr/0005-the-set-registers-what-the-caller-is-admitted-to-and-refuses-duplicates.md)                                                                   |
| [0006](./docs/adr/0006-each-handler-run-is-reported-to-observers-the-host-gives-the-set.md)                                        | [each handler run is reported to observers the host gives the set](./docs/adr/0006-each-handler-run-is-reported-to-observers-the-host-gives-the-set.md)                                                                                 |
| [0007](./docs/adr/0007-the-package-adds-no-error-class-hook-or-masking-for-handler-errors.md)                                      | [the package adds no error class, hook or masking for handler errors](./docs/adr/0007-the-package-adds-no-error-class-hook-or-masking-for-handler-errors.md)                                                                            |
| [0008](./docs/adr/0008-the-package-labels-the-sdks-spans-with-facts-about-the-caller-and-makes-none-itself.md)                     | [the package labels the SDK's spans with facts about the caller and makes none itself](./docs/adr/0008-the-package-labels-the-sdks-spans-with-facts-about-the-caller-and-makes-none-itself.md)                                          |
| [0009](./docs/adr/0009-the-content-of-a-tool-call-is-recorded-by-an-observer-the-host-installs.md)                                 | [the content of a tool call is recorded by an observer the host installs](./docs/adr/0009-the-content-of-a-tool-call-is-recorded-by-an-observer-the-host-installs.md)                                                                   |

## Open

| Question                                                                                                | The probe that settles it                                                                                                                                                                                                                                              | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Does the design hold over stdio? The in-memory transport stood for a long-lived connection.             | Run the outcome cases of every kind over the SDK's `StdioServerTransport`.                                                                                                                                                                                             | partly, on the built package with a child process (`test/stdio.integration.test.ts`, "lists and serves a tool, a prompt and a resource from a child process …"): a tool, a prompt and a resource are listed and used, a tool the caller is not admitted to is absent, and the observer writes `success`, `tool_error` and `error` for tools and `success` for the prompt and the resource. `input_required`, and `error` for a prompt or a resource, are not run                      |
| Do two sets on one server stay apart in the built package?                                              | Two sets with different names and URIs on one server: both lists are whole, and each run is reported to its own set's observers only. A second `registerAll` with a tool or prompt name, or a resource URI, that the server has throws the SDK's "already registered". | holds on the built package for all three kinds, in memory (`test/register-all.integration.test.ts`, "serves two sets on one server, reports each run to its own set's observers …")                                                                                                                                                                                                                                                                                                   |
| Does a failing observer stay contained in the built package?                                            | Between two other observers: one that throws at the start, one that throws at the end, and one whose end function returns a promise that rejects, with a tool, a prompt and a resource.                                                                                | holds on the built package for all three kinds, in memory and on both eras over HTTP (`test/observer-failure.integration.test.ts`, "that throws at the start …" and "that fails at the end …"): the client gets the bytes it gets without the failing observer, the two others get one start and one end each, one warning is emitted for each failure and the process goes on                                                                                                        |
| What does a call do when an observer throws a value with no string form, such as `Object.create(null)`? | Throw it at the start and in the end function.                                                                                                                                                                                                                         | holds on the built package for all three kinds, in memory and on both eras over HTTP (`test/observer-failure.integration.test.ts`, "that throws a value with no string form …"): the client gets the handler's answer and each failure gives its warning. Where `String()` throws, the message has the text of `util.inspect` without the value's own inspect function; the value thrown at the end has one that throws. The same holds for an `Error` whose `message` cannot be read |
| Does a cancel reach the handler of a 2025-11-25 client over `createMcpHandler`?                         | Cancel a call whose handler waits, with `legacy: 'stateless'`, and read `mcp.mcpReq.signal`; the same on the bare SDK.                                                                                                                                                 | no, probed without a test: two seconds after the cancel the signal was not aborted for a tool on the bare SDK, and after 1.5 seconds not for any of the three kinds in this package. The client gets its abort at once, and the handler runs on. In memory and on 2026-07-28 the signal aborts (`test/tool.integration.test.ts`, `test/http.integration.test.ts`)                                                                                                                     |
| What does the whole package add to a call?                                                              | Time a call with `observe`, both clock reads and one observer, against the same tool on the bare SDK; also a prompt, a resource and HTTP.                                                                                                                              | not run: only a wrap whose listener counted was timed, without the clock reads and before failures were contained                                                                                                                                                                                                                                                                                                                                                                     |
| What do Claude's clients do with a list that has a positive `ttlMs`?                                    | Read the request log of a test server with a 60 s hint.                                                                                                                                                                                                                | not run                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

## The same concepts in other systems

| System            | Their word                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Ours                                                                                          |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| C# SDK            | [`McpServerTool`](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/src/ModelContextProtocol.Core/Server/McpServerTool.cs#L185), [`McpServerPrompt`](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/src/ModelContextProtocol.Core/Server/McpServerPrompt.cs#L176), [`McpServerResource`](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/src/ModelContextProtocol.Core/Server/McpServerResource.cs#L211); [`WithTools`](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/src/ModelContextProtocol/McpServerBuilderExtensions.cs#L108); [`[Authorize]`](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/src/ModelContextProtocol.AspNetCore/AuthorizationFilterSetup.cs#L96) with `AddAuthorizationFilters`; [request filters](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/docs/concepts/filters.md#L411) | the three classes, same names; `McpServerPrimitives`; `access`; `observe`                     |
| Go SDK (official) | [`AddTool`](https://github.com/modelcontextprotocol/go-sdk/blob/efaaa89e081427590ed1b6bb085666495a83c148/mcp/server.go#L631); [`getServer func(*http.Request)`](https://github.com/modelcontextprotocol/go-sdk/blob/efaaa89e081427590ed1b6bb085666495a83c148/mcp/streamable.go#L288); [`AddReceivingMiddleware`](https://github.com/modelcontextprotocol/go-sdk/blob/efaaa89e081427590ed1b6bb085666495a83c148/mcp/server.go#L2149)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `McpServerTool`; the factory of `createMcpHandler` with `registerAll`; `observe`              |
| mcp-go            | [`ServerTool`](https://github.com/mark3labs/mcp-go/blob/47bf7a57871699750e84531d1e30dc5074693fbe/server/server.go#L110); [`AddTools`](https://github.com/mark3labs/mcp-go/blob/47bf7a57871699750e84531d1e30dc5074693fbe/server/server.go#L1174); [`WithToolFilter`](https://github.com/mark3labs/mcp-go/blob/47bf7a57871699750e84531d1e30dc5074693fbe/server/server.go#L96); [`Hooks`](https://github.com/mark3labs/mcp-go/blob/47bf7a57871699750e84531d1e30dc5074693fbe/server/hooks.go#L29)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `McpServerTool`; `registerAll`; `access`; `observe`                                           |
| GitHub MCP server | [`Inventory.RegisterAll(ctx, server, deps)`](https://github.com/github/github-mcp-server/blob/abadc771cdadacb4de16dc59dd8faf748ee82ab6/pkg/inventory/registry.go#L341); [the outcomes](https://github.com/github/github-mcp-server/blob/abadc771cdadacb4de16dc59dd8faf748ee82ab6/pkg/github/tool_call_logging.go#L38) `success`, `tool_error`, `error`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `McpServerPrimitives.registerAll(server, context)`; the same three words                      |
| nitro-mcp-toolkit | [`defineMcpTool`](https://github.com/nuxt-modules/mcp-toolkit/blob/3b42aad3a795b911f16c7069163c3151b0c64974/packages/nitro-mcp-toolkit/src/runtime/tool.ts#L173); [an observer](https://github.com/nuxt-modules/mcp-toolkit/blob/3b42aad3a795b911f16c7069163c3151b0c64974/packages/nitro-mcp-toolkit/src/runtime/observe.ts#L127), `operation(info) => ({ end, run })`, in the server's `observers`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `McpServerTool`; `McpObserver`, which returns the end function itself, in `observe.observers` |
| tmcp              | [`defineTool(options, execute)`](https://github.com/paoloricciuti/tmcp/blob/44fe3378beb448191baf45d22082efc5d282f16a/packages/tmcp/src/tool.js#L1), with `enabled`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `McpServerTool`; `access`, which also refuses the call                                        |
| xmcp              | [`authorize(ctx, component, operation)`](https://github.com/basementstudio/xmcp/blob/8dda944f7a93bdca9c266534f8b0231effa5e3d9/packages/xmcp/src/types/mcp-middleware.ts#L138), one predicate for the app                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `access`, one rule on each primitive                                                          |
| Effect            | [`Tool.make`](https://github.com/Effect-TS/effect/blob/dae59779ac627a6c5ba76f1f6e9a5977d52aa2ac/packages/effect/src/ai/Tool.ts#L1583); [`McpServer.visibility`](https://github.com/Effect-TS/effect/blob/dae59779ac627a6c5ba76f1f6e9a5977d52aa2ac/packages/effect/src/ai/McpServer.ts#L631)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `McpServerTool`, with the handler inside; `access`                                            |
| tRPC              | [`initTRPC.context<T>()`](https://github.com/trpc/trpc/blob/cc244082da130563811707d8d3bd0bbfef1c99dd/packages/server/src/unstable-core-do-not-import/initTRPC.ts#L141), the context typed once; [middleware that narrows it](https://trpc.io/docs/server/authorization)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | the request context; the admitted context of `access`                                         |
| AI SDK            | [`tool()`](https://github.com/vercel/ai/blob/d772fe3868e9822eab3fe91aacef2b34a050f0d4/packages/provider-utils/src/types/tool.ts#L380); [`options.context`](https://github.com/vercel/ai/blob/d772fe3868e9822eab3fe91aacef2b34a050f0d4/packages/provider-utils/src/types/tool-execute-function.ts#L38)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `McpServerTool`; `context` in the handler's second argument                                   |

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
| `agents` 0.38.1 (Cloudflare)         | Its `createMcpHandler` is the SDK's factory with a Worker signature: no definition value, no access rule, no report of a handler run.                            |
| `@cyanheads/mcp-ts-core` 0.13.27     | It takes over the process, logging and storage.                                                                                                                  |
| `nitro-mcp-toolkit` 0.5.0            | Its handlers take an H3 event, and it depends on `h3` (read, not run).                                                                                           |
| Node                                 | It has nothing: a search of the built-in modules' exports on Node 26.15.0 found no MCP or JSON-RPC.                                                              |

## Who uses what

| Consumer                                    | Uses                                                                                                    |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| the origin, an MCP server in a private repo | `McpServerTool`, `McpServerResource`, `access`, `McpServerPrimitives`, `observe`, and `./opentelemetry` |
