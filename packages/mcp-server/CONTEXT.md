# MCP server: glossary

> Design for review: no code yet.

- **Primitive** (`McpServerPrimitive`): the MCP specification's word for a tool, a prompt or a resource. Here it is a value at module scope: the SDK's registration config, an access rule and a handler.
- **Tool** (`McpServerTool`): a primitive the model calls, through `tools/call`.
- **Prompt** (`McpServerPrompt`): a primitive that gives messages to a client, through `prompts/get`. Its `argsSchema` types its arguments.
- **Resource** (`McpServerResource`): a primitive with a fixed URI that a client reads, through `resources/read`. A URI template is not a resource here; it gets its own class later.
- **Request context** (`Context`): the host's values for one request, such as the user and the database. The host builds it before `registerAll`. It is not the SDK's `ServerContext`, which a handler gets as `mcp`.
- **Access rule** (`access`, `McpAccess`): the type guard on each primitive that says whether a request context is admitted. It is required and synchronous.
- **Admitted context** (`Admitted`): the request context after the rule has narrowed it. The handler and `description` get this type.
- **Handler extra** (`McpHandlerExtra`): the second argument of every handler, `{ context, mcp }`: the admitted context and the SDK's own `ServerContext`.
- **Set of primitives** (`McpServerPrimitives`): all the primitives of one server, built once at module scope. It refuses duplicates.
- **Registration** (`registerAll`): putting on one server the primitives that one request context is admitted to. It happens once per server, before the server connects.
- **Call** (`McpCall`): one `tools/call`, `prompts/get` or `resources/read`, as the event reports it: the kind, the registered name and the outcome. It never holds input, result, error message or request context.
- **Outcome** (`McpCall['outcome']`): how a call ended.
  - `ok`: the handler returned and the SDK sent its result.
  - `tool-error`: a tool's handler returned `isError: true`.
  - `error`: the handler threw.
  - `invalid-input`: the SDK refused the arguments, and the handler never ran.
  - `invalid-output`: the handler returned, and the SDK refused the result.
  - `input-required`: the handler returned the SDK's `InputRequiredResult`, to ask the user and be called again.
  - `not-found`: the set registered no primitive of that name for this caller, either because it does not exist or because the caller is not admitted to it.
- **Calls channel** (`calls`): the Node `TracingChannel` the host creates, names and subscribes to. The set publishes each call on it, at `start` and at `asyncEnd`.
- **Mark** (internal): what the handler leaves for the middleware in an `AsyncLocalStorage` of the set: it returned, returned `isError`, or threw. With no mark, the handler never ran.
- **Protocol era**: which revision a client speaks. "Legacy" is 2025-11-25, which opens with a handshake; "modern" is 2026-07-28, where each request stands alone.
- **Placeholder** (internal): a primitive registered and removed at once for a kind with nobody admitted, so that the SDK installs that kind's list handler and the list answers empty.
- **Pass-through config**: the fields of the SDK's registration config that the package hands on without naming them, such as `title`, `icons`, `_meta` and, on a resource, `cacheHint`. Their types come from the SDK's own methods.
