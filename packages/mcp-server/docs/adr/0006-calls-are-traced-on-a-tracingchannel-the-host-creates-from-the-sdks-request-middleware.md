# Calls are traced on a TracingChannel the host creates, from the SDK's request middleware

Status: proposed for review (#10096, 2026-12-24).

## Context

A host wants one report for each tool call, prompt get and resource read: which one, and how it ended. The origin published from a wrapper around the handler, on a channel with one global name. A call with refused input left no trace, a call with refused output was reported as `ok`, and two servers in one process shared every report.

| Tool                  | Shape                                                                       | Source                                                                                                                                                       |
| --------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C# SDK                | request filters, a list for each method                                     | [filters.md](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/docs/concepts/filters.md#L411)                 |
| Go SDK                | request middleware, `AddReceivingMiddleware`                                | [server.go](https://github.com/modelcontextprotocol/go-sdk/blob/efaaa89e081427590ed1b6bb085666495a83c148/mcp/server.go#L2145)                                |
| mcp-go                | request `Hooks`, and handler middleware; carries the message and the result | [hooks.go](https://github.com/mark3labs/mcp-go/blob/47bf7a57871699750e84531d1e30dc5074693fbe/server/hooks.go#L29)                                            |
| fastmcp (Python)      | request middleware, with a ready `TimingMiddleware`                         | [timing.py](https://github.com/jlowin/fastmcp/blob/cbd0fbe9544985c55282c279ed64cd4fdae57789/fastmcp_slim/fastmcp/server/middleware/timing.py#L10)            |
| TS SDK v2             | request middleware `use`, and spans                                         | [opentelemetry.md](https://github.com/modelcontextprotocol/typescript-sdk/blob/09a097deb995baa66467bf044d21b62c1f9a0eef/docs/advanced/opentelemetry.md#L122) |
| mcp-use, xmcp         | middleware for each method                                                  | [middleware.mdx](https://github.com/mcp-use/mcp-use/blob/d514bd712f78d0d6d06e433943a708991141a1ce/docs/typescript/server/middleware.mdx#L87)                 |
| superset              | an emitter for each server, called around the handler; carries the result   | [define-tool.ts](https://github.com/superset-sh/superset/blob/aa8b84dbacfce6c1ce42e6a93e4478b1a0d5d99e/packages/mcp/src/define-tool.ts#L52)                  |
| umami                 | a log line around the handler: tool, ok, time                               | [tool.ts](https://github.com/umami-software/umami/blob/71b7be542490e6b7b342e4cf6873af592fbc1833/packages/mcp/src/lib/tool.ts#L91)                            |
| mcp-handler (outlier) | reports the HTTP exchange; an `isError` result counts as success            | [mcp-api-handler.ts](https://github.com/vercel/mcp-handler/blob/42c523f5d4e9c1dddc090b47f4409500efb06492/src/handler/mcp-api-handler.ts#L199)                |

Every SDK and framework here offers middleware around the request. Application code wraps the handler. We met no tool that uses `node:diagnostics_channel`.

### What each option sees

Measured on SDK 2.6.0:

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

- The host creates a `TracingChannel` and passes it as `calls`. The package publishes on it and does not subscribe. This is the Observer pattern (GoF), through Node's own primitive.
- The events come from the SDK's request middleware, `server.server.use`, for `tools/call`, `prompts/get` and `resources/read`. It sees what a handler wrapper cannot: refused input, refused output and unknown names.
- The proposed peer range of the SDK is `~2.6.0` (2.6.x only), for the owner's ruling, because a host sees it. The SDK says of `use`: "Experimental: may change in a minor release while the extensions SEPs settle". A host that moves to a new SDK minor then sees npm's peer conflict at install, before a `registerAll` that throws or events that stop. npm 12.2.3 reports the conflict as a warning (`ERESOLVE overriding peer dependency`) and still installs, and `npm ls` then fails (probed).
- A wrapper around the handler sets a mark in an `AsyncLocalStorage` that belongs to the set. The middleware reads the mark to learn what the handler did. No result text is parsed.
- The event holds `kind`, `name` and `outcome`, and nothing else of the call: no input, result, error message or host context. The name is the registered one; for a resource it is never the URI.
- The package reads no clock. A subscriber takes its own times at `start` and `asyncEnd`, and `calls.start.bindStore` gives each call a store that the handler and the subscriber share (probed on SDK 2.6.0).

Why a `TracingChannel`: Node marks it stable, it has a start and an end for each call, and it carries a store through the call. The host creates it, so the package owns no global channel name. Two sets on two servers with two channels did not mix (probed: 25 and 25 events).

### The outcomes

| Outcome          | Meaning                                                   | Tool | Prompt | Resource |
| ---------------- | --------------------------------------------------------- | ---- | ------ | -------- |
| `ok`             | the handler returned and the SDK accepted the result      | yes  | yes    | yes      |
| `error`          | the handler threw                                         | yes  | yes    | yes      |
| `tool-error`     | the handler returned `isError: true`                      | yes  | –      | –        |
| `invalid-input`  | the SDK refused the arguments; the handler never ran      | yes  | yes    | –        |
| `invalid-output` | the handler returned and the SDK refused what it returned | yes  | yes    | yes      |
| `input-required` | the handler asked the user first                          | yes  | yes    | yes      |
| `not-found`      | no such name for this caller; the event has no `name`     | yes  | yes    | yes      |

Each "yes" was probed on SDK 2.6.0 with the prototype. A prompt or resource gives `invalid-output` when it asks the user and the client cannot do that. `tool-error` belongs to tools only; a prompt or resource handler that returns an extra `isError` is [open](../../README.md#open).

`outcome` is absent at `start` and set before `asyncEnd`.

A `not-found` event has no name, because the name in the request is the client's text. It would put unbounded values into a metric label. It also covers a primitive that the caller is not admitted to: the event is the same as for a name that never existed.

With `input-required`, one use of a tool is two events on a 2026-07-28 client: `input-required`, then `ok`. On a long-lived 2025-11-25 connection it is one `ok` event, and the handler runs twice (both probed).

### The leak and its fix

Node's `tracePromise` writes the value and the error of the traced promise onto the event. When the middleware traced the SDK's own promise, the event held the result text, the error message and the name that the client sent (probed on SDK 2.6.0).

So the traced promise resolves to nothing. The middleware keeps the real result or error in a local variable, sets `outcome`, and returns or rethrows after the trace has ended. With this change, 54 events (18 cases on 3 transports) held no text of the client or the host.

### The cost of the whole layer

Node 26.15.0, SDK 2.6.0, in-memory transport, a no-op tool, 10,000 measured calls each, in 5 processes. Microseconds over a bare call:

| Option                                        | Added median         | Added p95 |
| --------------------------------------------- | -------------------- | --------- |
| Request middleware alone                      | +0.67                | +1.35     |
| The package, no channel                       | -0.15 (noise)        | +0.02     |
| The package, one subscriber                   | +1.76 (1.65 to 1.90) | +5.53     |
| The package, a channel with no subscriber     | +1.55                | +4.29     |
| The same, when the middleware returns at once | +0.51                | +0.41     |

The last row is the decision: with no subscriber, the middleware checks `calls.hasSubscribers` and calls the next step. It was measured in a second run of 5 processes, where the package with one subscriber cost +1.99 at the median and +9.28 at p95. Bare calls took about 17 µs here, against 9 µs above, because the test recorder writes each answer as JSON. Use the differences, not the totals.

Without `calls`, no middleware is installed and nothing is stored (probed on SDK 2.6.0).

## Alternatives

- Spans, through the SDK's `openTelemetry` option. They cannot tell a throw from a returned error, they carry no server name, and they record resource URIs and the error text of prompts and resources. A host can turn them on beside this event.
- A wrapper around the handler, as superset, umami and the origin have. It misses refused input and unknown names, and it reports refused output as `ok`.
- Middleware with no mark. It cannot tell a throw from a returned error, because the SDK has already turned the throw into a result.
- A callback `onCall(event)`. It is the cheapest. It gives one moment, not a start and an end, and it carries no store into the handler.
- A channel with a fixed name that the package owns, as the origin has. Two servers in one process share it.
- Keep the channel's `error` event, by a rejection with a constant error. The probe showed that it works on the channel alone. Subscribers would then read a failure in two places, and `outcome` already says it.
- The caret range from 2.6.0, which takes every later 2.x, with the risk accepted in words. A host could take each new SDK minor on its release day, with no release of this package. But a minor that changes `use` would then break an installed host inside the declared range, and npm would give no warning.

## Consequences

- Each SDK minor needs a release of this package, after its tests pass on that minor. Until then a host that heeds the conflict stays on 2.6.x.
- `use` may change in any SDK minor. [Pull request 3427](https://github.com/modelcontextprotocol/typescript-sdk/pull/3427) (open and not merged on 2026-12-24) adds `useIncoming` and deprecates `use`, which keeps working. The package keeps the middleware behind one internal function, so a rename is a one-line change and a release. Whether it merges, and when, is [open](../../README.md#open).
- The channel's `error` event never fires. A subscriber reads `outcome` at `asyncEnd`.
- A subscriber that throws ends the process, after the client got its answer (probed). Node does this for each `diagnostics_channel`. The package does not guard against it.
- There is no event for what the SDK refuses before the middleware: a `scopeChallenge` 403 (probed), a rule that throws, and a server factory that throws.
- An item that the host registers on the server without the package gives an event with no name. It reads `ok` when the call succeeds and `not-found` when it fails (probed on SDK 2.6.0). Register every item through the set.
- Some outcomes are coarse. An invalid resource URI reads `not-found`. A malformed prompt or resource result reads `ok`, because the SDK sends it unchecked (probed on SDK 2.6.0).
- The event object has a key `result` with the value `undefined`. Node writes it.
- stdio was not run. The in-memory transport stands for it until the probe in the README's [Open](../../README.md#open) table runs.
