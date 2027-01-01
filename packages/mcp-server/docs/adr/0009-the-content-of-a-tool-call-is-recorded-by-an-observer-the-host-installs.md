# The content of a tool call is recorded by an observer the host installs

Status: ruled by Ezz on 2027-01-01: the trace of a tool call holds its whole input and output. Replaces the line of ADR 0006 that an observer never gets the input or the result.

## Context

With `openTelemetry: true` the SDK writes a span for each `tools/call`. It says which tool ran and not what it was asked or what it answered, so a trace of a wrong answer cannot be read without running the call again.

OpenTelemetry's GenAI convention names two attributes for this, `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result`, and makes both opt-in, because they can hold sensitive data. The tools are split on the default: most tracing products, and Vercel's AI SDK, record both; the convention and Claude Code record neither until asked; the official MCP SDKs for TypeScript and Python record neither.

## Decision

- An observer gets the input of a tool or a prompt, and the result that a handler returned. The input is what the handler is called with, after the schema parsed it. A resource's operation has no input, as its URI stays out. The host's context stays out too.
- The subpath `@deepagents/mcp-server/opentelemetry` exports one observer, `recordToolCalls`. It writes the two attributes on the span that is active when the handler starts, which is the SDK's `tools/call` span.
- Installing the observer is the opt-in. A host that does not install it records nothing, and there is no second switch.

### Why an observer

The set already tells observers of each handler run, and contains one that fails. The SDK's request middleware, `server.use`, could read both too, but the SDK marks it experimental. In the handlers, every tool must remember it.

### Why an object and not a JSON string

The convention says not to serialize these values. OpenTelemetry's JavaScript SDK 3.2.0 takes an object as a span attribute, and a hosted tracing backend was probed on 2027-01-01: it stores the object form and queries its fields, a result of 4 MB included.

The result has the convention's shape: `value` is the `structuredContent`, `parts` are the `content` blocks. An image or audio block is a `blob` with its bytes. A block that the convention has no part for, such as a `resource`, is an `_OTHER` part with its own fields.

### Why through JSON first

One `Date` anywhere in an object makes OpenTelemetry drop the whole attribute without a notice (probed on SDK 3.2.0). So the input, the `structuredContent` and the `_OTHER` blocks go through JSON first. For a result, that is also the form the client gets. The bytes of a `blob` stay out of that step.

## Alternatives

- `recordInputs` and `recordOutputs` settings, as in Vercel's AI SDK and Sentry. They wait for a consumer that wants only a part.
- JSON strings, as Vercel's AI SDK writes them. The convention says not to, and a length limit would cut one into invalid JSON.

## Consequences

- Inputs and outputs can hold private data, and they go wherever the host's spans go. The README says so.
- A call refused by its schema never reaches a handler, so it records nothing.
- A handler that throws, or that asks the user for input, leaves the input alone.
- The package sets no size limit.
- A value that JSON cannot hold, such as a `BigInt` that the schema made from the input, fails the observer. The call goes on, the span gets neither attribute, and the package emits an `McpObserverFailedWarning` (probed).
- Without `openTelemetry: true` there is no span of the SDK, and the attributes go to the span that is active around it, if there is one.
- The subpath loads neither the main entry nor the MCP SDK, as in ADR 0008: it imports only a type.
- No package here calls it (ADR 0001). Its tests drive it through the SDK's `createMcpHandler`.
