# Access is a required type guard and a primitive the caller is not admitted to is not registered

Status: ruled by Ezz on 2026-12-24 in the paper review (#10096): a required type guard, and no ranked audiences in the package.

## Context

A server often offers one caller less than another. The specification of 2026-07-28 allows a list to [vary by the authorization of the request](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/fb2bcf7ed6be7c262d60b4323690b08d08b8c1ad/docs/specification/2026-07-28/server/tools.mdx#L67). Of the 11 MCP tools in the survey that ship a rule, 9 hide the item and refuse the call.

| Tool                  | Shape                                                                                             | Source                                                                                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| fastmcp (Python)      | a predicate on the item; hides and refuses, all kinds; "not found or not authorized"              | [authorization.py](https://github.com/jlowin/fastmcp/blob/cbd0fbe9544985c55282c279ed64cd4fdae57789/fastmcp_slim/fastmcp/utilities/authorization.py#L47)                                             |
| Effect                | a predicate on a group; hides and refuses, all kinds; as if it was not registered                 | [McpServer.ts](https://github.com/Effect-TS/effect/blob/dae59779ac627a6c5ba76f1f6e9a5977d52aa2ac/packages/effect/src/ai/McpServer.ts#L631)                                                          |
| xmcp                  | one predicate for the app; hides and refuses, all kinds; the SDK's "not found"                    | [mcp-middleware.ts](https://github.com/basementstudio/xmcp/blob/8dda944f7a93bdca9c266534f8b0231effa5e3d9/packages/xmcp/src/types/mcp-middleware.ts#L138)                                            |
| sentry-mcp            | a filter before registration; tools only; the SDK's "not found"                                   | [availability.ts](https://github.com/getsentry/sentry-mcp/blob/33288d3efa85d654970bba7dc13a613c21bcdfcc/packages/mcp-core/src/tools/catalog-runtime/availability.ts#L220)                           |
| mcp-go                | a function over the list; hides and refuses tools and prompts; "not found"                        | [server.go](https://github.com/mark3labs/mcp-go/blob/47bf7a57871699750e84531d1e30dc5074693fbe/server/server.go#L96)                                                                                 |
| langfuse              | an action on the definition; hides and refuses, tools only                                        | [define-tool.ts](https://github.com/langfuse/langfuse/blob/55f7e1053b71db24a712d01f58a1ace1cd9585d0/web/src/features/mcp/core/define-tool.ts#L66)                                                   |
| C# SDK                | `[Authorize]`, turned on by a filter; hides and refuses, all kinds; "Access forbidden"            | [AuthorizationFilterSetup.cs](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/src/ModelContextProtocol.AspNetCore/AuthorizationFilterSetup.cs#L96) |
| MCP-Nest              | decorators for scopes and roles; hides and refuses, tools only; the answer names what is required | [tool-authorization.service.ts](https://github.com/rekog-labs/MCP-Nest/blob/90ad441a6525efcd1b47c9ca46cbd1b04763a5c2/packages/mcp-nest/src/mcp/services/tool-authorization.service.ts#L194)         |
| TS SDK v2 (outlier)   | `scopeChallenge`; refuses with HTTP 403 and does not hide                                         | [authorization.md](https://github.com/modelcontextprotocol/typescript-sdk/blob/09a097deb995baa66467bf044d21b62c1f9a0eef/docs/serving/authorization.md#L137)                                         |
| mcp-ts-core (outlier) | a list of scopes; refuses, and we found no hiding                                                 | [toolHandlerFactory.ts](https://github.com/cyanheads/mcp-ts-core/blob/267132ac36565ce4cd2324e73069b6b540a7783a/src/mcp-server/tools/utils/toolHandlerFactory.ts#L120)                               |
| tRPC (not MCP)        | middleware that refuses and narrows the type of `ctx`                                             | [docs](https://trpc.io/docs/server/authorization)                                                                                                                                                   |

No MCP tool in the survey narrows the handler's type from the rule. tRPC does.

The answer on the SDK's [issue 836](https://github.com/modelcontextprotocol/typescript-sdk/issues/836) to tools per caller is to register only that caller's tools in the `createMcpHandler` factory.

## Decision

- `access` is required on every primitive. It is a type guard over the host's request context, `(context: Context) => context is Admitted`. It is a Specification (Evans): a predicate as a value, which says who satisfies it.
- The guard narrows `context` in the handler and in `description: (context) => …`. A handler behind a `staff` guard reads `context.user.email` with no check of its own.
- A rule that lets everyone in is written out: `(_context: RequestContext): _context is RequestContext => true`. There is no default.
- `registerAll` runs each rule once and registers only what it admits. Hide and refuse are this one act. The caller gets the SDK's own "not found".
- The rule is synchronous. The host finds out who the caller is before it calls `registerAll`. A plain boolean function and an async rule do not compile, so a promise can never count as "admitted".
- The package does not catch what a rule throws. Over `createMcpHandler` the client gets HTTP 500 and `onerror` gets the same error object.
- The package has no ranked audiences (`everyone < staff < admin`). The host writes its own guards, and one guard can call another.
- `scopeChallenge` stays the host's separate step for OAuth scopes. It needs the item to stay visible, so that the client can ask for the scope and try again. It passes through like any SDK field (ADR 0002). Only the SDK's Streamable HTTP transport checks it: in memory, the handler ran although the challenge refused (probed on SDK 2.6.0). A host uses `access` for what must never run.

Probed on SDK 2.6.0, over the in-memory transport and both eras of `createMcpHandler`: for a primitive that the caller is not admitted to, 30 of 30 answers and 3 of 3 handshakes were byte for byte those of a server where it never existed.

### Capabilities do not depend on the caller

A client of the 2025-11-25 era keeps the capabilities of its handshake. So the server declares `tools`, `prompts` and `resources` for every kind that the set holds, whoever the caller is. It declares `listChanged: false`, because each request has a new server and nothing sends that notice.

To declare the capability is not enough. The SDK installs a kind's list handler on the first registration of that kind, so `prompts/list` would answer -32601. For a kind where the caller is admitted to nothing, `registerAll` registers one placeholder and removes it at once. The list is then empty and `listChanged` stays `false` (both probed on SDK 2.6.0).

### The 13 ways a list per caller goes wrong

The survey found 13. This design closes them so:

| #   | Failure                                                         | Here                | How                                                                                                                                                                  |
| --- | --------------------------------------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The item is hidden but still runs                               | by construction     | it is not registered, so there is nothing to run (probed)                                                                                                            |
| 2   | The rule covers one kind only                                   | by construction     | `access` is required on all three classes                                                                                                                            |
| 3   | The item is refused but its name is visible                     | by construction     | it is not in the list (probed). A host that adds `scopeChallenge` asks for a visible name                                                                            |
| 4   | `completion/complete` answers for a hidden prompt               | by construction     | it gives an error and no values (probed)                                                                                                                             |
| 5   | No caller counts as allowed                                     | left to the host    | the package has no default, but the guard is the host's. A context with no user must fail the host's own guard                                                       |
| 6   | A list marked `public` reaches another caller                   | left to the host    | the package sets no cache hint. The SDK's default is `private` with `ttlMs: 0`                                                                                       |
| 7   | A `private` list with a positive `ttlMs` outlives a role change | left to the host    | the same. With 60 s, one client still listed the admin tool after its token changed (probed)                                                                         |
| 8   | A cache on the server has no caller in its key                  | left to the host    | the package has no cache. A host that puts one in front adds the caller to the key                                                                                   |
| 9   | `listChanged: true` is declared but nothing is sent             | by documented limit | the package declares `false` (probed). It keeps a value that the host already set on `McpServer`, and there an empty `{}` turns into `true` (probed on the bare SDK) |
| 10  | The answer shows that the item exists                           | by construction     | the answers are the bytes of a name that never existed (probed)                                                                                                      |
| 11  | The rule is declared but not switched on                        | by construction     | `registerAll` is the only way from the set to the server, and it runs the rule                                                                                       |
| 12  | The rule throws                                                 | by construction     | the error propagates and no server is built, so nothing is served (probed)                                                                                           |
| 13  | A transport skips the rule                                      | by construction     | the rule runs at registration, before any transport (probed in memory and over HTTP). stdio is [open](../../README.md#open)                                          |

## Alternatives

- Hide with a flag and check nothing at the call, as tmcp's `enabled` does. The hidden tool ran and answered "ADMIN DATA" (probed on tmcp 1.20.1).
- Register everything and check in the call only, as `scopeChallenge` and mcp-ts-core do. The caller sees names that it cannot use.
- Answer "forbidden", as the C# SDK and MCP-Nest do. It helps an honest caller, and it tells every caller that the item exists.
- Register all and call the SDK's `.disable()` on the rest. The SDK then answers "disabled", not "not found", which shows the name (read in the SDK's source).
- One predicate for the whole app, as xmcp has. The rule is then away from the tool, and it cannot narrow that tool's handler.
- A rule that returns a plain boolean, as fastmcp and Effect have. The handler then checks for the user a second time, or casts.
- An async rule. It would make registration async, and an `await` left out would admit everyone.
- Ranked audiences, as the origin had. No tool in the survey ships them, and the ranks are one host's organization.

## Consequences

- Each primitive names who may use it, also when that is everyone.
- A caller who lost a right gets "not found", not a reason. A host that wants to say "ask for access" registers a tool that says it.
- The admitted set is fixed when `registerAll` runs. With a server for each request, a role change counts on the next request. On a long-lived server it counts when the client connects again.
- One rule that throws fails the whole request, also for tools that everyone may use.
- The placeholder is a registration that exists only to make the SDK install a handler. It depends on how SDK 2.6.0 works inside; a test must hold it.
- The `completions` capability still varies by caller: it is there only when an admitted prompt has a completer.
- Every list cache hint is the host's. A host that sets a positive `ttlMs` accepts row 7.
