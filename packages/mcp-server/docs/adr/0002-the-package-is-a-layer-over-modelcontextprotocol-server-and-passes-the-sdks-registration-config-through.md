# The package is a layer over `@modelcontextprotocol/server` and passes the SDK's registration config through

Status: ruled by Ezz on 2026-12-24 in the paper review (#10096): a layer over the SDK whose registration config passes through, with title, annotations and outputSchema optional as in the SDK.

## Context

The official TypeScript SDK v2, `@modelcontextprotocol/server`, already serves MCP. `createMcpHandler` is a `fetch(Request)` that builds a server for each request and answers both protocol eras. The SDK validates input and output, writes OpenTelemetry spans, and has an extension for skills.

The origin wrapped the SDK's registration methods and named each field again. Every field that it did not name was lost: prompt arguments and completion, `title` on prompts and resources, `icons`, `cacheHint`, `scopeChallenge`, most of `_meta`, binary resources, and `InputRequiredResult` (a handler asks the user in the middle of a call).

How other layers relate to the protocol:

| Tool              | Shape                                                                | Source                                                                                                                                                                          |
| ----------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| nitro-mcp-toolkit | a layer over the same SDK v2; handlers take an H3 event              | [definition.ts](https://github.com/nuxt-modules/mcp-toolkit/blob/3b42aad3a795b911f16c7069163c3151b0c64974/packages/nitro-mcp-toolkit/src/runtime/definition.ts#L226)            |
| GitHub MCP server | its own package `inventory` over the official Go SDK                 | [registry.go](https://github.com/github/github-mcp-server/blob/abadc771cdadacb4de16dc59dd8faf748ee82ab6/pkg/inventory/registry.go#L15)                                          |
| sentry-mcp        | a helper over the SDK, with its own config type                      | [types.ts](https://github.com/getsentry/sentry-mcp/blob/33288d3efa85d654970bba7dc13a613c21bcdfcc/packages/mcp-core/src/tools/types.ts#L160)                                     |
| umami             | a helper over the SDK, tools only, with its own config type          | [tool.ts](https://github.com/umami-software/umami/blob/71b7be542490e6b7b342e4cf6873af592fbc1833/packages/mcp/src/lib/tool.ts#L14)                                               |
| mcp-handler       | a wrapper on the SDK's handler; the initializer gets only the server | npm, 2.6.0 (2026-12-16)                                                                                                                                                         |
| C# SDK (outlier)  | the definition values are inside the SDK itself                      | [McpServerTool.cs](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/src/ModelContextProtocol.Core/Server/McpServerTool.cs#L185) |
| tmcp (outlier)    | its own protocol code, not the SDK                                   | npm, 1.20.1 (2026-10-26)                                                                                                                                                        |

The TypeScript SDK has no definition value on its main branch. [Issue 3271](https://github.com/modelcontextprotocol/typescript-sdk/issues/3271) and issue 2298 ask for one and have no decision from a maintainer.

## Decision

- `@modelcontextprotocol/server` is a peer dependency with the range `^2.6.0`. The host builds the `McpServer` and passes it in. Two copies of the SDK would be two `McpServer` types. The package calls no API that the SDK marks experimental, so a caret range is enough.
- `@zukhruf/async` is the one dependency, for a type: `Pick<Clock, 'performance'>`, the clock of `observe` (ADR 0006). It is a dependency and not a dev dependency, because the package's published types name it. `@deepagents/providers` takes its clock the same way (`packages/providers/docs/adr/0002-providers-takes-its-clock-from-zukhruf-async.md`).
- The config of each class is the SDK's own registration config, taken from the SDK's types: `Parameters<McpServer['registerTool']>[1]`, `Parameters<McpServer['registerPrompt']>[1]` and `Parameters<McpServer['registerResource']>[2]`. The SDK does not export the first two under a name.
- The layer types only what it changes or adds: `name`, `uri`, `access`, `handler`, the schemas (so that they type the handler) and `description` (text, or a function of the admitted context).
- `title`, `annotations` and `outputSchema` are optional, as in the SDK.
- Every other field passes through and is not named here. Probed on SDK 2.6.0: `icons`, `_meta`, `scopeChallenge` and `cacheHint` are accepted where the SDK has them for that kind, and a misspelled field does not compile.
- Schemas are the SDK's `StandardSchemaWithJSON`. The package does not depend on zod.

What stays the SDK's:

| Job                                        | Owner                                                             |
| ------------------------------------------ | ----------------------------------------------------------------- |
| HTTP serving, for both protocol eras       | `createMcpHandler`                                                |
| Checking input and output against a schema | `registerTool`, `registerPrompt`                                  |
| The JSON text beside `structuredContent`   | the SDK, when the tool declares `outputSchema`                    |
| Protocol-level events and spans            | the SDK's request middleware `use` and its `openTelemetry` option |
| Skills                                     | the SDK's `ext/skills`                                            |

### No result helpers

A handler returns `{ structuredContent }` and no `content`. When the tool declares `outputSchema`, the types accept this and the SDK writes the JSON text itself (probed on SDK 2.5.0 and 2.6.0). The origin's `toolResult` answered a type error that came from its own type `ToolResult = CallToolResult`, not from the SDK. A tool without `outputSchema` still writes its `content`.

### MCP Apps

A tool links to a `ui://` view through `_meta`, so the package needs no dependency on `@modelcontextprotocol/ext-apps`. The host writes both keys:

```ts
_meta: { ui: { resourceUri }, 'ui/resourceUri': resourceUri }
```

With both keys, `tools/list` is byte for byte the answer that `registerAppTool` of ext-apps gives. With the `ui` key only, it differs (probed on SDK 2.6.0 and ext-apps 2.2.0).

## Alternatives

- Name each field in our own config type, as sentry-mcp and umami do. It gives a config type that is easy to read. The origin did this, and it lost the fields listed above.
- Write the protocol ourselves, as tmcp does. The SDK already owns it, for both eras.
- Make the SDK a plain dependency. The host needs the SDK for its own `McpServer`, so two versions could be installed.
- Register through the SDK's `ServerExtension`, its one value that can be mounted. It is experimental, needs an `id` with a prefix, and shows that `id` to each client as a protocol extension.
- Require `title`, `annotations` and `outputSchema` on a tool, as the origin did. The SDK does not, and a tool that has no structured result has no output schema.
- Declare a clock type of our own. `@zukhruf/async` already holds it, and our own packages come first.
- Ship `toolResult` and `toolError`. Five places hold such helpers, but the SDK now does the work of the first, and the second is an object literal.

## Consequences

- A field that a later SDK adds passes through when the SDK adds it to the overload the types are derived from. `Parameters<…>` reads the last overload of a method, and for tools and prompts that is the deprecated raw-shape one. It carries the same fields today. A field that the SDK adds only to the current overload does not compile here until this package changes, so each SDK bump needs a check.
- A field that the SDK removes stops compiling in the host, which is where the fix belongs.
- With the caret range a host can install an SDK minor before this repo has tested it. Two things here rest on how SDK 2.6.0 works: the overload above, and the placeholder of ADR 0004. The package's tests must hold both, and run on each SDK minor when this repo takes it.
- An SDK major is a major of this package.
- The prototype needs eight type assertions, all where a generic schema meets the SDK's overloads.
- A host that shows an MCP App writes one key that ext-apps marks deprecated, until its clients read the other one.
- Resource templates do not come through this path. They need their own class (ADR 0003).
