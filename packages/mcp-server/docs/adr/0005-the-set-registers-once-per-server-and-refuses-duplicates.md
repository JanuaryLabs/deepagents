# The set registers once per server and refuses duplicates

Status: proposed for review (#10096, 2026-12-24).

## Context

The primitives of ADR 0003 are values. Something has to put them on a server, run the access rule for one caller (ADR 0004) and report the calls (ADR 0006). With `createMcpHandler` this happens on each request, because each request has a new server.

| Tool                        | Shape                                                                 | Source                                                                                                                                                                             |
| --------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| nitro-mcp-toolkit           | three lists on the handler's options                                  | [handler.ts](https://github.com/nuxt-modules/mcp-toolkit/blob/3b42aad3a795b911f16c7069163c3151b0c64974/packages/nitro-mcp-toolkit/src/runtime/handler.ts#L247)                     |
| tmcp                        | a list method for each kind: `server.tools([…])`                      | [README](https://github.com/paoloricciuti/tmcp/blob/44fe3378beb448191baf45d22082efc5d282f16a/packages/tmcp/README.md#L365)                                                         |
| mcp-ts-core                 | three lists on the app                                                | [app.ts](https://github.com/cyanheads/mcp-ts-core/blob/267132ac36565ce4cd2324e73069b6b540a7783a/src/core/app.ts#L277)                                                              |
| C# SDK                      | a list for each kind on the builder                                   | [builder](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/src/ModelContextProtocol/McpServerBuilderExtensions.cs#L108)            |
| mcp-go                      | a list for each kind: `AddTools(tools ...ServerTool)`                 | [server.go](https://github.com/mark3labs/mcp-go/blob/47bf7a57871699750e84531d1e30dc5074693fbe/server/server.go#L1174)                                                              |
| umami                       | a loop over an exported array                                         | [server.ts](https://github.com/umami-software/umami/blob/71b7be542490e6b7b342e4cf6873af592fbc1833/packages/mcp/src/server.ts#L46)                                                  |
| Payload                     | a record for each kind; the key is the name                           | [types.ts](https://github.com/payloadcms/payload/blob/c3bb921197a77055b2870b1f63206c935adb3893/packages/plugin-mcp/src/types.ts#L332)                                              |
| Go SDK                      | one call for each item, on a server for each request                  | [streamable.go](https://github.com/modelcontextprotocol/go-sdk/blob/efaaa89e081427590ed1b6bb085666495a83c148/mcp/streamable.go#L288)                                               |
| GitHub MCP server (outlier) | one value for all kinds, built once: `RegisterAll(ctx, server, deps)` | [registry.go](https://github.com/github/github-mcp-server/blob/abadc771cdadacb4de16dc59dd8faf748ee82ab6/pkg/inventory/registry.go#L341)                                            |
| fastmcp, Python (outlier)   | a provider that holds all kinds                                       | [local_provider.py](https://github.com/PrefectHQ/fastmcp/blob/cbd0fbe9544985c55282c279ed64cd4fdae57789/fastmcp_slim/fastmcp/server/providers/local_provider/local_provider.py#L51) |

The majority gives plain lists to a server that the tool owns. Here the host owns the server, so a list needs something that registers it. GitHub's `Inventory` is in the same position, over the official Go SDK, and it is the precedent for this shape.

## Decision

- `new McpServerPrimitives([...], { calls? })` takes one list with all three kinds. The host builds it once, at module scope. It is a Registry (Fowler): one known object that holds the primitives. It registers them for each request.
- `registerAll(server, context)` is its one method. It puts on this server what this context is admitted to.
- The set infers the host's context type from its primitives. A primitive with a smaller base context joins the set. A primitive whose base context does not fit, and a call of `registerAll` with the wrong context, do not compile (probed on SDK 2.6.0 with TypeScript 5.9.3 and 7.1.2).
- The constructor throws `McpDuplicatePrimitiveError` for two primitives of one kind with the same name, and for two resources with the same URI. URIs are compared as the SDK compares them, by `new URL(uri).href`, so `UI://app/cards.html` equals `ui://app/cards.html`. A tool and a prompt may share a name. The prototype makes these checks with a plain `Error` (probed); the class comes with the code.
- `registerAll` on a server that already had a `registerAll`, of this set or another one, throws `McpPrimitivesAlreadyRegisteredError`.
- `registerAll` runs before `server.connect`. After it, the SDK throws "Cannot register capabilities after connecting to transport" (probed on SDK 2.6.0). The package adds no error of its own for this.

Each error class has the house form: its own file, `extends Error`, a literal `name`, and no shared base class.

### Why one set per server

Each set with a channel installs its own middleware, and middleware sees every call on its server. With two sets on one server, each call gave two events: the right one, and one from the other set with no name (probed on SDK 2.6.0). A host would count each call twice.

The guard itself is not proven. The prototype does not have it, and the README lists it under [Open](../../README.md#open) with its probe: a second `registerAll` on one server throws, and two servers in one process still work.

## Alternatives

- Three lists, one for each kind, as most tools have. The class of a primitive already says its kind, so the lists would repeat it, and a tool in the wrong list would need a check.
- A plain function `registerAll(server, primitives, context)`. The duplicate check would run on each request, and the channel would travel with each call.
- A `register(server, context)` method on each primitive, as the origin has. A host that calls it alone skips the duplicate check, the capabilities and the middleware. GitHub has such a method too, and hides it behind `RegisterAll`.
- Let two sets share one server and merge their events. The sets would have to know each other. A host that wants two groups joins two arrays: `new McpServerPrimitives([...a, ...b])`.
- Keep the last of two duplicates. The tool that disappears is then found by a user.

## Consequences

- A duplicate name fails when the host starts, not on the first request that meets it.
- The duplicate check ignores the rule. Two tools with one name and rules that never admit the same caller are refused too.
- The check covers the set only. An item that the host registers on the server by itself is outside it.
- A plugin that wants to add tools gives its primitives to the host. It cannot register a set of its own on the host's server.
- The guard needs a record of the servers that were used. It must not keep a server alive.
