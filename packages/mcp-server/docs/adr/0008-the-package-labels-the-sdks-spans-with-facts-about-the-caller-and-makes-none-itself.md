# The package labels the SDK's spans with facts about the caller and makes none itself

Status: ruled by Ezz on 2026-12-30: the code moves here from the origin's server as a subpath with a recipe, with its names as they are. Amended on 2027-01-01 by ADR 0009: the subpath now also writes the content of a tool call on the SDK's span.

## Context

With `openTelemetry: true` the SDK writes a span for each request (ADR 0002 leaves spans to it). The span says which tool ran. It does not say who called: not the user, whom only the host knows, and not the conversation or the id of the tool call, which some clients send in `_meta` under keys of their own. The steps below the tool, such as a database query, do not say it either.

The SDK already hands `_meta` to OpenTelemetry's global propagator, and OpenTelemetry already calls each span processor at the start of a span. What is missing is the part between the two.

## Decision

The subpath `@deepagents/mcp-server/opentelemetry` has three parts, and none of them makes a span:

- `CallerPropagator` reads the keys that the host names from `_meta` into the OpenTelemetry context.
- `withCaller` puts there what the server knows itself, such as the user. It wins over what a client sends.
- `CallerSpanProcessor` writes these facts on each span at its start.

ADR 0002 stays true: protocol-level spans are the SDK's.

### Why a subpath

`@opentelemetry/api` is an optional peer dependency, and the main entry's own code does not import it. A host that does not trace installs and sets up nothing for it. The subpath imports neither the main entry nor the MCP SDK, so a server that registers its tools on the bare SDK can use it too.

The SDK itself has `@opentelemetry/api` as a dependency and imports it, on SDK 2.6.0. So the API module is loaded with the main entry in every case, through the SDK. What stays optional is the OpenTelemetry SDK, the exporter and this code.

### Why the client's keys are the host's settings

The keys are not a standard, and most are undocumented: a client can change one at any time. As a setting, a new key is one line in the host and no release of this package. The README says which key each client sends and how that is known.

### Why not baggage

OpenTelemetry's baggage also carries values in the context. Its propagator sends them on, in a header, to every service that the server calls. A user and a conversation would then leave the server without anybody deciding it. The facts are under a context key of the package's own, and `inject` does nothing.

### Why the sampler is the host's line

OpenTelemetry's default sampler obeys the caller's `traceparent`: a caller that says "not sampled" gets no spans. `AlwaysOnSampler` of OpenTelemetry closes that, in one line. How much to sample is a question of the host's cost and traffic, so the package documents the line and sets no sampler.

## Alternatives

- Set the attributes in each tool's handler. Every tool must remember it, and the steps below the tool stay without them.
- An observer (ADR 0006). It is told of a handler run and gets neither the request nor the span's children.
- A list of the known clients in the package. Each change of a client would be a release here.
- A package of its own. It serves only MCP servers, and a host would install and update two packages.

## Consequences

- A host that uses the subpath writes three things: the propagator, the processor and `withCaller`.
- What a client sends is on the span of the MCP request and the spans below it. A span that was open before, such as the one of the HTTP request, gets only what `withCaller` sets.
- The host's list of propagators and processors replaces OpenTelemetry's own, so it must name the trace context and the exporter too.
- A value is a string of 1 to 256 characters. Another value is dropped without a notice, because the caller chooses it and each span stores a copy.
- No package here calls the subpath (ADR 0001). Its tests drive it through the SDK's `createMcpHandler`.
