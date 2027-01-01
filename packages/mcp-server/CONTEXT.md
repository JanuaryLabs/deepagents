# MCP server: glossary

> Design ruled on 2026-12-24 (#10096). The code lives in this package.

- **Primitive** (`McpServerPrimitive`): the MCP specification's word for a tool, a prompt or a resource. Here it is a value at module scope: the SDK's registration config, an access rule and a handler.
- **Tool** (`McpServerTool`): a primitive the model calls, through `tools/call`.
- **Prompt** (`McpServerPrompt`): a primitive that gives messages to a client, through `prompts/get`. Its `argsSchema` types its arguments.
- **Resource** (`McpServerResource`): a primitive with a fixed URI that a client reads, through `resources/read`. A URI template is not a resource here; it gets its own class later.
- **Request context** (`Context`): the host's values for one request, such as the user and the database. The host builds it before `registerAll`. It is not the SDK's `ServerContext`, which a handler gets as `mcp`.
- **Access rule** (`access`, `McpAccess`): the type guard on each primitive that says whether a request context is admitted. It is required and synchronous.
- **Admitted context** (`Admitted`): the request context after the rule has narrowed it. The handler and `description` get this type.
- **Handler extra** (`McpHandlerExtra`): the second argument of every handler, `{ context, mcp }`: the admitted context and the SDK's own `ServerContext`.
- **Set of primitives** (`McpServerPrimitives`): all the primitives of one server, built once at module scope. It refuses duplicates.
- **Registration** (`registerAll`): putting on one server the primitives that one request context is admitted to. It happens before the server connects.
- **Operation** (`McpOperation`): one run of a handler, as an observer is told of it: the kind, the registered name and, for a tool or a prompt, the input after the schema parsed it. A call that the SDK answers without the handler is not an operation.
- **Observer** (`McpObserver`): a function the host gives the set in `observe`. It is called with the operation when a handler is about to run, and returns the function that is called when the handler has settled. The observer is synchronous; the function it returns may be asynchronous. It never gets the request context or the URI of a resource. Nothing it returns or throws reaches the client.
- **Observer failure** (`McpObserverFailedWarning`): what an observer threw, what the promise of its end function rejected with, or an asynchronous observer that a host without types passed. The call goes on without that observer. The package emits the failure as a Node process warning; `cause` is the failure, `detail` names the operation.
- **Outcome** (`McpOperationEnd['outcome']`): what the handler did. It does not say what the client got.
  - `success`: the handler returned.
  - `tool_error`: a tool's handler returned `isError: true`.
  - `input_required`: the handler returned the SDK's `InputRequiredResult`, to ask the user and be called again.
  - `error`: the handler threw. This end alone carries `error`, the thrown value; the other three carry `result`, the returned one. They are the objects that the SDK reads next, so an observer does not change them.
- **Clock** (`observe.clock`): where `durationMs` is read from, the `performance` of `Clock` in `@zukhruf/async`. The host passes `globalThis`, a test passes a fake clock.
- **Caller facts** (`CallerFacts`, in `./opentelemetry`): what the spans of a request say about who called, such as the user and the conversation. Each is a span attribute with a string value. The host gives the ones it knows to `withCaller`; the client sends the others in `_meta`, under the keys that the host names (`CallerKeys`).
- **Recorded tool call** (`recordToolCalls`, in `./opentelemetry`): the input and the output of a tool call, on the SDK's span of that call. An observer writes them, so a host that does not install it records none.
- **Protocol era**: which revision a client speaks. "Legacy" is 2025-11-25, which opens with a handshake; "modern" is 2026-07-28, where each request stands alone.
- **Placeholder** (internal): a primitive registered and removed at once for a kind with nobody admitted, so that the SDK installs that kind's list handler and the list answers empty.
- **Pass-through config**: the fields of the SDK's registration config that the package hands on without naming them, such as `title`, `icons`, `_meta` and, on a resource, `cacheHint`. Their types come from the SDK's own methods.
