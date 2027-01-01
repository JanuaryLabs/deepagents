# Each handler run is reported to observers the host gives the set

Status: decided by the main session from the leaders on 2026-12-24 (#10096), after Ezz answered the review's question on the call event with "learn from leaders". Amended on 2027-01-01 by ADR 0009: an observer now also gets the input of a tool or a prompt, and the result.

## Context

A host wants to know which tool, prompt or resource ran, how it ended and how long it took. The origin published this from a wrapper around the handler, on a channel with one global name, so two servers in one process shared every report.

### What the SDKs ship

| SDK              | Form, on the server                                                      | Level                               | Outcome words                                            | A throw told from a returned error                        | Source                                                                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------ | ----------------------------------- | -------------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C# SDK           | filter with `next`, a list for each method; an OpenTelemetry activity    | request                             | on the span: `tool_error`, a code, or the exception type | yes, in a filter                                          | [filters.md](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/docs/concepts/filters.md#L350)                            |
| Go SDK           | middleware around the method handler                                     | request                             | none                                                     | yes, `result.GetError()`                                  | [server.go](https://github.com/modelcontextprotocol/go-sdk/blob/efaaa89e081427590ed1b6bb085666495a83c148/mcp/server.go#L2149)                                           |
| mcp-go           | middleware, and `Hooks` for before, success and error                    | hooks: request; middleware: handler | none                                                     | yes, a Go `error` against `IsError`                       | [hooks.go](https://github.com/mark3labs/mcp-go/blob/47bf7a57871699750e84531d1e30dc5074693fbe/server/hooks.go#L29)                                                       |
| Python SDK       | middleware with `call_next`; an OpenTelemetry middleware                 | request                             | none                                                     | not checked                                               | [context.py](https://github.com/modelcontextprotocol/python-sdk/blob/528341bdd3b0a60b68823050865b18243e6c49ac/src/mcp/server/context.py#L182)                           |
| fastmcp (Python) | middleware class; ready logging and timing classes; spans                | request                             | `_success` or `_error` at the end of a log event         | yes for an exception; a returned error logs as `_success` | [middleware.py](https://github.com/PrefectHQ/fastmcp/blob/cbd0fbe9544985c55282c279ed64cd4fdae57789/fastmcp_slim/fastmcp/server/middleware/middleware.py#L239)           |
| TS SDK v2        | `use(method, (request, ctx, next))`, experimental; `openTelemetry: true` | request, before validation          | on the span: `tool_error`, or a JSON-RPC code            | no                                                        | [protocol.ts](https://github.com/modelcontextprotocol/typescript-sdk/blob/09a097deb995baa66467bf044d21b62c1f9a0eef/packages/core-internal/src/shared/protocol.ts#L2148) |

All six ship middleware with `next`, on the server; in five it is around the request, in mcp-go around the handler.

### What the layers over an SDK ship

| Layer (its base)                         | Own seam or the base's                   | Form                                                               | Level                                     | Outcome words                                                                                                   | A throw told from a returned error                                            | Source                                                                                                                                                           |
| ---------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| nitro-mcp-toolkit (h3-mcp, or TS SDK v2) | own                                      | an observer, `operation(info) => ({ end, run })`; own spans        | handler                                   | `success`, `tool_error`, `error`, `refused`, `cancelled`, `input_required`                                      | built in                                                                      | [observe.ts](https://github.com/nuxt-modules/mcp-toolkit/blob/3b42aad3a795b911f16c7069163c3151b0c64974/packages/nitro-mcp-toolkit/src/runtime/observe.ts#L127)   |
| GitHub MCP server (Go SDK)               | both                                     | handler middleware with `next`, for tools; a ready log line        | handler                                   | `success`, `tool_error`, `error`                                                                                | built in                                                                      | [tool_call_logging.go](https://github.com/github/github-mcp-server/blob/abadc771cdadacb4de16dc59dd8faf748ee82ab6/pkg/github/tool_call_logging.go#L38)            |
| mcp-handler (TS SDK v2)                  | own                                      | own spans, by patching the transport; `onEvent` callback           | JSON-RPC message; `onEvent`: HTTP request | `success`, `input_required`, `request_error`, `execution_failure`; the tool may set `api_error` or `tool_error` | by the tool's own code                                                        | [message-spans.ts](https://github.com/vercel/mcp-handler/blob/42c523f5d4e9c1dddc090b47f4409500efb06492/src/telemetry/message-spans.ts#L371)                      |
| mcp-use (TS SDK v2)                      | own; the base's for the list methods     | `server.on('mcp:tools/call:complete')`, and middleware with `next` | handler, for tools and resources          | none                                                                                                            | possible in the middleware; the `:complete` observer does not fire on a throw | [server.ts](https://github.com/mcp-use/mcp-use/blob/d514bd712f78d0d6d06e433943a708991141a1ce/libraries/typescript/packages/server/src/server.ts#L1067)           |
| xmcp (TS SDK v2)                         | own, and it hands over the raw server    | middleware with `next`; ready log lines                            | tools: handler; the rest: request         | `success`, `failure`, `cancelled`, `input_required`, `unknown`                                                  | built in                                                                      | [mcp-middleware.ts](https://github.com/basementstudio/xmcp/blob/8dda944f7a93bdca9c266534f8b0231effa5e3d9/packages/xmcp/src/runtime/utils/mcp-middleware.ts#L160) |
| mcp-ts-core (TS SDK v2)                  | both                                     | own spans, metrics and logs; no function from the host found       | handler, output check and formatting      | `ok`, `error`, `cancelled`                                                                                      | not found                                                                     | [performance.ts](https://github.com/cyanheads/mcp-ts-core/blob/267132ac36565ce4cd2324e73069b6b540a7783a/src/utils/internal/performance.ts#L512)                  |
| Mastra `MCPServer` (TS SDK v2)           | own                                      | spans in Mastra's own tracing                                      | request handler                           | none: the span ends, or it has an error                                                                         | built in                                                                      | [server.ts](https://github.com/mastra-ai/mastra/blob/a87cc350f1548f8fef81547dd9ddbd9b0381f8c0/packages/mcp/src/server/server.ts#L1033)                           |
| MCP-Nest (TS SDK v2) (outlier)           | neither: NestJS interceptors and filters | what Nest gives                                                    | handler                                   | none                                                                                                            | possible                                                                      | [mcp.strategy.ts](https://github.com/rekog-labs/MCP-Nest/blob/90ad441a6525efcd1b47c9ca46cbd1b04763a5c2/packages/mcp-nest/src/mcp/transport/mcp.strategy.ts#L162) |

- 7 of the 8 ship their own seam, and none leaves the host with the base's alone. Of the 7 over TS SDK v2, 6 ship their own.
- In 5 of the 7 the host gives the server a function (nitro-mcp-toolkit, the GitHub MCP server, mcp-handler, mcp-use, xmcp). That is the majority.
- No single shape has a majority. Of those 5, 3 take middleware with `next` (GitHub, mcp-use, xmcp) and 3 take a read-only observer or callback (nitro-mcp-toolkit, mcp-use, mcp-handler).
- 4 of the 7 write their own spans (nitro-mcp-toolkit, mcp-handler, mcp-ts-core, Mastra).
- Two use the same words: `tool_error` for a returned error, `error` for a throw, `success` for the rest (nitro-mcp-toolkit and GitHub).

A caution about the count. The SDK's `use` and its spans both shipped first in 2.5.0, on 2026-12-08. The layers' seams that were checked for age are older: mcp-use 2026-07-17, xmcp 2026-10-05, mcp-handler 2026-11-12, nitro-mcp-toolkit 2026-11-30. So the count shows what a layer needs. It does not show that the leaders weighed the SDK's own seams and refused them.

nitro-mcp-toolkit is the closest precedent, and not a perfect one: the SDK is its optional engine, and its stated reason for its own seam is to report the same way on two engines ([pull request 442](https://github.com/nuxt-modules/mcp-toolkit/pull/442)).

### What each option sees

Measured on SDK 2.6.0, before this design:

| Case                                      | Spans                                 | Request middleware (`use`) | Channel around the handler    | Listener around the handler |
| ----------------------------------------- | ------------------------------------- | -------------------------- | ----------------------------- | --------------------------- |
| ok                                        | ok                                    | ok                         | ok                            | ok                          |
| input refused                             | `tool_error`                          | tool-error                 | **nothing**                   | **nothing**                 |
| output refused                            | `tool_error`                          | tool-error                 | **`ok`, wrong**               | **`ok`, wrong**             |
| handler throws (tool)                     | `tool_error`                          | tool-error                 | error                         | error                       |
| handler returns `isError`                 | `tool_error`                          | tool-error                 | tool-error                    | tool-error                  |
| a throw told from a returned error        | no                                    | no                         | yes                           | yes                         |
| unknown tool, prompt or resource          | code -32602, not flagged as an error  | throws -32602              | **nothing**                   | **nothing**                 |
| prompt with bad arguments                 | code -32602                           | throws -32602              | **nothing**                   | **nothing**                 |
| prompt or resource throws a plain `Error` | -32603                                | throws the original error  | error                         | error                       |
| refused by `scopeChallenge` (HTTP 403)    | nothing                               | nothing                    | nothing (not run)             | nothing (not run)           |
| two servers in one process                | mixed: no server name                 | apart                      | mixed: one global channel     | apart                       |
| stability                                 | option documented, names experimental | experimental               | Node marks the channel stable | ours                        |

### Overhead

Node 26.15.0, AMD Ryzen 9 9950X, SDK server and client 2.6.0, protocol 2025-11-25, in-memory transport, a no-op tool with one input field. All options ran in one process, one call of each per round, 10,000 measured calls each, in 9 processes. Microseconds for a round trip, client included:

| Option                                  | Median | p95  | Added median (range) | Added p95 (range)  |
| --------------------------------------- | ------ | ---- | -------------------- | ------------------ |
| Bare                                    | 8.74   | 16.0 | –                    | –                  |
| Spans, with a processor that reads them | 12.38  | 23.8 | +3.65 (3.24 to 3.98) | +7.8 (6.4 to 10.0) |
| Request middleware                      | 9.28   | 17.2 | +0.59 (0.47 to 0.63) | +1.2 (1.0 to 1.6)  |
| Channel around the handler              | 9.26   | 16.9 | +0.53 (0.48 to 0.57) | +1.2 (0.9 to 1.6)  |
| Listener around the handler             | 8.98   | 16.5 | +0.25 (0.22 to 0.27) | +0.5 (0.3 to 0.7)  |

Caveats: other work held the machine at a load of 150 to 215 on 32 threads. The options shared one process, so they also shared compiled code. The reporter only counted. Prompts, resources, HTTP and concurrent calls were not timed.

No option alone sees every case and tells a throw from a returned error. The cost is too small to decide.

## Decision

The host gives the set observers, and the package calls them around each handler run. This is the Observer pattern (GoF): the set tells a list of functions what happened, and knows nothing about them.

```ts
import type { Clock } from '@zukhruf/async';

/** One run of a handler. */
export type McpOperation = {
  readonly kind: 'tool' | 'prompt' | 'resource';
  readonly name: string;
};

export type McpOperationEnd =
  | {
      readonly outcome: 'success' | 'tool_error' | 'input_required';
      readonly durationMs: number;
    }
  | { readonly outcome: 'error'; readonly error: unknown; readonly durationMs: number };

/** Called when a handler is about to run; the function it returns is called when the handler has settled. */
export type McpObserver = (
  operation: McpOperation,
) => (end: McpOperationEnd) => void | Promise<void>;

/** An observer failed, and the call went on without it. `cause` is what the observer threw. */
export class McpObserverFailedWarning extends Error {
  readonly code: 'DEEPAGENTS_MCP_SERVER_OBSERVER_FAILED';
  readonly detail: string;
  constructor(failure: unknown, operation: McpOperation);
}

new McpServerPrimitives(primitives, {
  observe?: { clock: Pick<Clock, 'performance'>; observers: readonly McpObserver[] },
});
```

- The report comes from a wrapper around the handler, put on at registration. nitro-mcp-toolkit, GitHub and xmcp do the same for tools. The package installs no SDK middleware and keeps no `AsyncLocalStorage`.
- An observer gets the kind, the registered name, the outcome, the duration and, for `error`, the thrown value. It never gets the input, the result or the host's context. For a resource the name is never its URI.
- The thrown value is given because it is lost otherwise: the SDK keeps only its message ([mcp.ts](https://github.com/modelcontextprotocol/typescript-sdk/blob/09a097deb995baa66467bf044d21b62c1f9a0eef/packages/server/src/server/mcp.ts#L367)). nitro-mcp-toolkit gives it too. It is the same object that the SDK reads next, so a host must not change it: an observer that set `error.message` changed what the client got, for a tool and for a prompt (probed). Nothing an observer returns or throws reaches the client.
- The clock is required with `observe`. A library that measures time takes the clock from its caller: `globalThis` in production, a fake clock in a test. The time starts after the observers were told, so it is the handler's alone.
- A failing observer is contained. The package catches what an observer throws, at the start and at the end, and what the promise of an end function rejects with. The handler runs, and the client gets the handler's own result or error. The other observers still get their start and their end; one that threw at the start gave no end function, so it gets no end. Both leaders with a read-only observer do this: nitro-mcp-toolkit catches and logs it ([observe.ts](https://github.com/nuxt-modules/mcp-toolkit/blob/3b42aad3a795b911f16c7069163c3151b0c64974/packages/nitro-mcp-toolkit/src/runtime/observe.ts#L289)), and mcp-use says "Throwing is logged and does not fail the request" ([server.ts](https://github.com/mcp-use/mcp-use/blob/d514bd712f78d0d6d06e433943a708991141a1ce/libraries/typescript/packages/server/src/server.ts#L1067)).
- The end function may return a promise, and its type says so, as nitro-mcp-toolkit's `end` does. With `void` alone, a host whose lint has `strict-void-return` could not write an asynchronous end function.
- The start is synchronous. An `async` observer does not compile, but a host without types can pass one. Its promise is not kept as the end function. The package emits what it rejects with as the warning, or a `TypeError` when it fulfils, and the call goes on. nitro-mcp-toolkit contains its start hook too.
- All observers of a run get the same operation and the same end. Their fields are `readonly`, so that no observer changes what the next one reads.
- The failure is not hidden. The package has no logger and writes nothing to the console, so it calls `process.emitWarning` with an `McpObserverFailedWarning`, one for each failure. The class has the form that zukhruf's root ADR 0011 rules for a package warning ("A package warning is an instance of its own class, which the package exports") and that this repo follows, as `ScheduleClockWarning` in `@deepagents/eve` does: it extends `Error` with no shared base, and has its own `name`, a literal `code`, the kind and the name as `detail`, and what the observer threw as `cause`. A host listens with `process.on('warning', …)`.
- Without `observe`, a handler is wrapped only to pass it `{ context, mcp }`.

### The outcomes

| Outcome          | What the handler did                                                            | Tool | Prompt | Resource |
| ---------------- | ------------------------------------------------------------------------------- | ---- | ------ | -------- |
| `success`        | returned                                                                        | yes  | yes    | yes      |
| `tool_error`     | returned `isError: true`                                                        | yes  | –      | –        |
| `input_required` | returned the SDK's `InputRequiredResult`, read with its `isInputRequiredResult` | yes  | yes    | yes      |
| `error`          | threw                                                                           | yes  | yes    | yes      |

Probed on SDK 2.6.0 with a prototype of this design, over the in-memory transport and both eras of `createMcpHandler`. `input_required` was run for all three kinds. A prompt or a resource whose handler returns an extra `isError: true` reads `success`.

### What an observer does not see

| Case                                                       | The observer gets |
| ---------------------------------------------------------- | ----------------- |
| input or arguments the SDK refuses                         | nothing           |
| an unknown name, or one the caller is not admitted to      | nothing           |
| a `scopeChallenge` that answers HTTP 403                   | nothing           |
| a tool's result the SDK refuses after the handler returned | `success`         |

All four were probed on the prototype. nitro-mcp-toolkit documents the first limit for its own observer: "The engine rejects invalid arguments before any handler runs, so no operation hook sees them" ([hooks-observers.md](https://github.com/nuxt-modules/mcp-toolkit/blob/3b42aad3a795b911f16c7069163c3151b0c64974/apps/docs/content/5.observability/8.hooks-observers.md)). For all but the 403, the README points at the SDK's spans and `use`. The 403 shows in neither; the host sees it in the HTTP response.

## Alternatives

- Let a throwing observer fail the call: it is not caught, so nothing is hidden and the package needs no warning. It goes against both leaders with a read-only observer, nitro-mcp-toolkit and mcp-use. It also did three kinds of harm, each probed on a prototype that worked so. The observer's message replaced what the client got, also when the handler had returned. The observers told of a start before the one that threw got no end, so a count of running handlers never came down. And a promise that an end function rejected was an unhandled rejection, which ended the Node process for every caller.
- The first design of this paper: a Node `TracingChannel` that the host creates, fed from the SDK's request middleware, with a mark that the handler leaves for it. It did see refused input and unknown names, which this design gives up and leaves to the SDK. It lost because no leader has it: no MCP layer ships a tracing channel, and none joins `use` with a mark. It also rested on an API that the SDK marks experimental. A host that wants a channel publishes to one from its observer.
- Middleware with `next`, as GitHub, mcp-use, xmcp and all six SDKs have. It is the most general form: it can change or stop a call. But the host must then find the outcome itself, which four layers build in (nitro-mcp-toolkit, GitHub, xmcp, Mastra).
- Spans of our own, as nitro-mcp-toolkit, mcp-handler, mcp-ts-core and Mastra write. The SDK now ships spans, and a host would get each call twice.
- Nothing at all: point at the SDK's `use` and spans. The SDK alone cannot tell a throw from a returned error, because it turns a tool's throw into a plain `isError` result and drops the thrown value.
- A single callback at the end. It is smaller, but an observer then has no place for what it opens at the start, such as a count of running handlers.

## Consequences

- The host logs why a handler threw without a `catch` in each handler. The thrown value can hold a secret, so what goes to the log is the host's choice.
- An observer reports what the handler did, not what the client got. A result that the SDK refuses reads `success`. A handler that asks for input from a client without that capability reads `input_required`, and the client gets an error (probed).
- One use of a tool that asks the user is two reports, `input_required` and then `success`, on a 2026-07-28 client and on a long-lived 2025-11-25 connection (both probed). The handler runs twice in both. Over stateless HTTP on 2025-11-25 there is `input_required` alone (probed).
- A call that the client cancels has no outcome of its own. A handler that rejects when the signal aborts reads `error`, and nothing is sent to the client (probed).
- An observer that fails costs its own report and nothing else. The built package's tests show it with a tool, a prompt and a resource, in memory and on both eras over HTTP (`test/observer-failure.integration.test.ts`): the client gets the same bytes as without it, the observers before and after it get one start and one end each, one warning comes with the thrown value as its `cause`, and the process goes on.
- The warning's message ends with the `message` of an `Error`, without its class name, and with the string form of any other value.
- An observer can throw a value that `String()` cannot convert, such as `Object.create(null)`. The warning's message then has the text of `util.inspect` with `customInspect: false`, which runs no code of the value, so building the warning does not throw.
- Without a listener, Node prints each warning to stderr, unless the process runs with `--no-warnings`. An observer that fails on every call gives one warning for every call.
- The package does not wait for an end function that returns a promise (probed). The client has its answer first, and a later rejection becomes the same warning.
- An item that the host registers on the server without the package gives no report.
- With one listener that only counted, a wrap added 0.25 µs to a bare call at the median (the last row under Overhead). The two clock reads were not in that measurement, and the whole package was not timed. That is in the README's [Open](../../README.md#open) table.
