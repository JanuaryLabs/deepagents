# How do the leading tools design per-caller authorization, call events and errors on MCP servers?

Verdict: (1) Of 11 MCP tools with an authorization rule, 9 both hide the item and refuse the call; the most common answer is "not found", and a 403 scope challenge serves OAuth scopes only. None of the MCP tools narrows the handler's caller type after the rule; only tRPC (and the origin, an MCP server in a private repo) does. (2) Leaders report calls from request middleware, not from the handler. On SDK 2.6.0 that is also the only push option that sees input-validation refusals and unknown names; it costs about 0.6 µs a call against 0.5 for a tracing channel, 0.25 for a listener and 3.7 for spans, so cost decides nothing. But `use` is experimental and an open pull request deprecates it for `useIncoming`. (3) The SDK sends a thrown message to the model word for word; C#, Effect and langfuse mask it, Go and superset do not.
Inferred: none

Files were read from source tarballs or `gh api` at the commits listed under Searched, not through the web pages the links open. Prior probes (tmcp, fastmcp for TypeScript, xmcp) come from [npm-and-node-offer.md](./npm-and-node-offer.md) and were not repeated.

## Findings

| Finding                                                                                                                                                                                                                                                                                                                       | Evidence                                                                                                                                                                                                                                                      | Proof  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| The 2026-07-28 spec lets a list "vary by the authorization presented on the request", never per connection. A per-caller list is therefore allowed.                                                                                                                                                                           | [tools.mdx L67](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/fb2bcf7ed6be7c262d60b4323690b08d08b8c1ad/docs/specification/2026-07-28/server/tools.mdx#L67)                                                                                | read   |
| The spec asks for `"private"` on "filtered list results that vary per user", and access control on every item whatever the scope says.                                                                                                                                                                                        | [caching.mdx L108](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/fb2bcf7ed6be7c262d60b4323690b08d08b8c1ad/docs/specification/2026-07-28/server/utilities/caching.mdx#L108)                                                                | read   |
| The SDK defaults to `ttlMs: 0, cacheScope: "private"`, so a per-caller list is safe until someone sets a hint.                                                                                                                                                                                                                | scope.ts output below; [resultCacheHints.ts L13](https://github.com/modelcontextprotocol/typescript-sdk/blob/09a097deb995baa66467bf044d21b62c1f9a0eef/packages/core-internal/src/shared/resultCacheHints.ts#L13)                                              | probed |
| `scopeChallenge` does not hide: the tool stays in `tools/list` and the call gets HTTP 403 `insufficient_scope`.                                                                                                                                                                                                               | scope.ts output below                                                                                                                                                                                                                                         | probed |
| `requireScopes` lets a request with no `authInfo` through: the guarded tool ran.                                                                                                                                                                                                                                              | scope.ts, "scopes undefined"; [scopeChallenge.ts L69](https://github.com/modelcontextprotocol/typescript-sdk/blob/09a097deb995baa66467bf044d21b62c1f9a0eef/packages/server/src/server/scopeChallenge.ts#L69)                                                  | probed |
| A call refused by `scopeChallenge` is seen by neither `use` middleware nor the spans, as it is answered in the HTTP layer.                                                                                                                                                                                                    | scope.ts: "middleware: NONE, spans: tools/list"                                                                                                                                                                                                               | probed |
| `scopeChallenge` covers call, get and read only, not `completion/complete`.                                                                                                                                                                                                                                                   | [mcp.ts L231](https://github.com/modelcontextprotocol/typescript-sdk/blob/09a097deb995baa66467bf044d21b62c1f9a0eef/packages/server/src/server/mcp.ts#L231) and its switch                                                                                     | read   |
| With a positive `ttlMs`, a caller can see another caller's list even with `private`, when clients share a store without `cachePartition`, or when one client's token changes.                                                                                                                                                 | cache.ts output below                                                                                                                                                                                                                                         | probed |
| Only `use` and the spans see invalid input, unknown names and refused output. Handler wraps miss the first two and report refused output as `ok`.                                                                                                                                                                             | cases.ts output below                                                                                                                                                                                                                                         | probed |
| At request level a throw and a returned `isError` look the same; only a handler wrap tells them apart. The SDK flattens the throw first.                                                                                                                                                                                      | cases.ts; [issue 3304](https://github.com/modelcontextprotocol/typescript-sdk/issues/3304), open                                                                                                                                                              | probed |
| Spans record resource URIs, and the message of an error a prompt or resource throws. The rule "never input or text" needs a filter there.                                                                                                                                                                                     | span.ts output below; [opentelemetry.md L122](https://github.com/modelcontextprotocol/typescript-sdk/blob/09a097deb995baa66467bf044d21b62c1f9a0eef/docs/advanced/opentelemetry.md#L122)                                                                       | probed |
| Spans carry no server name, so two servers in one process cannot be told apart from the span alone.                                                                                                                                                                                                                           | cases.ts, "no server attribute"; span.ts lists every attribute                                                                                                                                                                                                | probed |
| `use` "may change in a minor release while the extensions SEPs settle". SEP-3371, which requires JSON-RPC middleware of Tier 1 SDKs, was accepted on 2026-11-28 and is not Final.                                                                                                                                             | [protocol.ts L250](https://github.com/modelcontextprotocol/typescript-sdk/blob/09a097deb995baa66467bf044d21b62c1f9a0eef/packages/core-internal/src/shared/protocol.ts#L250); [issue 3248](https://github.com/modelcontextprotocol/typescript-sdk/issues/3248) | read   |
| Open pull request 3427 adds `useIncoming` and `useOutgoing` and marks `use` deprecated both on the extension context and in the base `protocol.ts` (`@deprecated Use useIncoming`), so `server.server.use` is affected. Its examples call `next(request)`, not `next(request, ctx)`. All stay experimental; it is not merged. | [pull 3427](https://github.com/modelcontextprotocol/typescript-sdk/pull/3427)                                                                                                                                                                                 | read   |
| Node 26 docs mark `tracingChannel()` and class `TracingChannel` "Stability: 2 - Stable".                                                                                                                                                                                                                                      | [Node docs](https://nodejs.org/docs/latest-v26.x/api/diagnostics_channel.md)                                                                                                                                                                                  | read   |
| Span and attribute names are also marked experimental.                                                                                                                                                                                                                                                                        | [opentelemetry.md L26](https://github.com/modelcontextprotocol/typescript-sdk/blob/09a097deb995baa66467bf044d21b62c1f9a0eef/docs/advanced/opentelemetry.md#L26)                                                                                               | read   |
| The SDK maintainers' answer to per-caller tools is to register only that caller's tools in the `createMcpHandler` factory, which is what the origin does. SEP-1881 (scope-filtered discovery) was closed on 2026-06-24.                                                                                                       | [issue 836](https://github.com/modelcontextprotocol/typescript-sdk/issues/836) last comment (marked as generated by Claude Code); [SEP-1881](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/1881)                                        | read   |

## Leaders

### 1. Authorization per caller

| Tool                   | Rule form and place                                        | Hides / refuses                       | Kinds                                   | Refused caller gets                                                                            | Snippet and source                                                                                                                                                                                                                                                                                                                                                                            | Proof         |
| ---------------------- | ---------------------------------------------------------- | ------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| C# SDK                 | attribute on method or class, turned on by a filter        | yes / yes                             | tools, prompts, resources, templates    | JSON-RPC InvalidRequest, "Access forbidden"                                                    | `[Authorize(Roles = "Admin")]`; [AuthorizationFilterSetup.cs L96](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/src/ModelContextProtocol.AspNetCore/AuthorizationFilterSetup.cs#L96)                                                                                                                                                       | read          |
| Go SDK                 | none built in; middleware, or a server per request         | by hand                               | any method                              | by hand                                                                                        | `AddReceivingMiddleware(middleware ...Middleware)`; [server.go L2149](https://github.com/modelcontextprotocol/go-sdk/blob/efaaa89e081427590ed1b6bb085666495a83c148/mcp/server.go#L2149)                                                                                                                                                                                                       | read          |
| mcp-go                 | function over the list, a server option                    | yes / yes                             | tools and prompts; no resource filter   | "tool '%s' not found", InvalidParams                                                           | `func(ctx, tools []mcp.Tool) []mcp.Tool`; [server.go L96](https://github.com/mark3labs/mcp-go/blob/47bf7a57871699750e84531d1e30dc5074693fbe/server/server.go#L96), [server.go L2378](https://github.com/mark3labs/mcp-go/blob/47bf7a57871699750e84531d1e30dc5074693fbe/server/server.go#L2378)                                                                                                | read          |
| fastmcp (Python)       | predicate `auth=` on the item, or `AuthMiddleware` for all | yes / yes                             | all, and completion                     | "not found or not authorized"; `InsufficientScopeError` for scopes                             | `AuthCheck = Callable[[AuthContext], bool]`; [authorization.py L47](https://github.com/jlowin/fastmcp/blob/cbd0fbe9544985c55282c279ed64cd4fdae57789/fastmcp_slim/fastmcp/utilities/authorization.py#L47), [authorization.py L352](https://github.com/jlowin/fastmcp/blob/cbd0fbe9544985c55282c279ed64cd4fdae57789/fastmcp_slim/fastmcp/server/middleware/authorization.py#L352)               | read          |
| TS SDK v2              | `scopeChallenge` on the registration                       | no / yes                              | tools, prompts, resources               | HTTP 403 `insufficient_scope`                                                                  | `scopeChallenge: requireScopes('notes:write')`; [authorization.md L137](https://github.com/modelcontextprotocol/typescript-sdk/blob/09a097deb995baa66467bf044d21b62c1f9a0eef/docs/serving/authorization.md#L137)                                                                                                                                                                              | probed        |
| xmcp                   | one predicate for the app, in the middleware file          | yes / yes                             | all, and completion                     | the SDK's own "not found"                                                                      | `authorize(ctx, component, operation) => boolean`; [mcp-middleware.ts L138](https://github.com/basementstudio/xmcp/blob/8dda944f7a93bdca9c266534f8b0231effa5e3d9/packages/xmcp/src/types/mcp-middleware.ts#L138), [mcp-authorization.ts L207](https://github.com/basementstudio/xmcp/blob/8dda944f7a93bdca9c266534f8b0231effa5e3d9/packages/xmcp/src/runtime/utils/mcp-authorization.ts#L207) | probed before |
| langfuse               | RBAC action on the definition, plus `isAvailable`          | yes / yes                             | tools                                   | unavailable: "Unknown tool", like an absent one; action denied: protocol error with the reason | `action: McpToolAction`; [define-tool.ts L66](https://github.com/langfuse/langfuse/blob/55f7e1053b71db24a712d01f58a1ace1cd9585d0/web/src/features/mcp/core/define-tool.ts#L66), [tools.ts L215](https://github.com/langfuse/langfuse/blob/55f7e1053b71db24a712d01f58a1ace1cd9585d0/web/src/features/mcp/server/tools.ts#L215)                                                                 | read          |
| superset               | none per tool; every handler gets a signed-in context      | no / no                               | –                                       | tool error "Unauthorized"                                                                      | `ctx = getMcpContextFromExtra(extra)`; [define-tool.ts L147](https://github.com/superset-sh/superset/blob/aa8b84dbacfce6c1ce42e6a93e4478b1a0d5d99e/packages/mcp/src/define-tool.ts#L147)                                                                                                                                                                                                      | read          |
| sentry-mcp             | access and capability lists, filtered before registration  | yes / yes, by absence                 | tools                                   | SDK "not found"                                                                                | `if (!isAllowedByAccess({ tool, context })) continue`; [availability.ts L220](https://github.com/getsentry/sentry-mcp/blob/33288d3efa85d654970bba7dc13a613c21bcdfcc/packages/mcp-core/src/tools/catalog-runtime/availability.ts#L220)                                                                                                                                                         | read          |
| Effect                 | predicate as middleware on a group                         | yes / yes                             | all, and completion                     | "as if it was not registered"                                                                  | `McpServer.visibility(() => Effect.map(CurrentUser, (user) => user.isAdmin))`; [McpServer.ts L631](https://github.com/Effect-TS/effect/blob/dae59779ac627a6c5ba76f1f6e9a5977d52aa2ac/packages/effect/src/ai/McpServer.ts#L631)                                                                                                                                                                | read          |
| Mastra                 | outside policy service (FGA) set on the server             | yes / yes                             | tools; no prompt or resource check seen | a denied error, reported as a tool error                                                       | `await this.enforceToolExecutionFGA(name, requestContext)`; [server.ts L2598](https://github.com/mastra-ai/mastra/blob/a87cc350f1548f8fef81547dd9ddbd9b0381f8c0/packages/mcp/src/server/server.ts#L2598)                                                                                                                                                                                      | read          |
| mcp-handler            | none; the initializer gets only the server                 | –                                     | –                                       | –                                                                                              | prior report, Candidates table                                                                                                                                                                                                                                                                                                                                                                | read          |
| mcp-use                | middleware by hand, list and call apart                    | by hand                               | tools, prompts, resources               | by hand                                                                                        | `server.use("mcp:tools/list", …filter)`; [middleware.mdx L161](https://github.com/mcp-use/mcp-use/blob/d514bd712f78d0d6d06e433943a708991141a1ce/docs/typescript/server/middleware.mdx#L161)                                                                                                                                                                                                   | read          |
| mcp-ts-core            | scope list `auth: [...]` on the definition                 | no hiding found / yes                 | tools, resources                        | Forbidden "Insufficient permissions.", scope names withheld                                    | `withRequiredScopes(def.auth, appContext)`; [toolHandlerFactory.ts L120](https://github.com/cyanheads/mcp-ts-core/blob/267132ac36565ce4cd2324e73069b6b540a7783a/src/mcp-server/tools/utils/toolHandlerFactory.ts#L120)                                                                                                                                                                        | read          |
| MCP-Nest               | decorators for scopes, roles, public                       | yes / yes                             | tools                                   | InvalidRequest naming what is required; 403 challenge for scopes                               | `@ToolScopes(['admin', 'write'])`; [tool-authorization.service.ts L194](https://github.com/rekog-labs/MCP-Nest/blob/90ad441a6525efcd1b47c9ca46cbd1b04763a5c2/packages/mcp-nest/src/mcp/services/tool-authorization.service.ts#L194)                                                                                                                                                           | read          |
| Outside: tRPC          | middleware on a reusable procedure                         | – / yes                               | –                                       | `UNAUTHORIZED`                                                                                 | `return opts.next({ ctx: { user: ctx.user } })`: the type narrows; [docs](https://trpc.io/docs/server/authorization)                                                                                                                                                                                                                                                                          | read          |
| Outside: Apollo Router | directives on the field                                    | no / yes: field is null with an error | –                                       | `UNAUTHORIZED_FIELD_OR_TYPE`                                                                   | "authorization directives don't affect introspection"; [docs](https://www.apollographql.com/docs/graphos/routing/security/authorization)                                                                                                                                                                                                                                                      | read          |
| Outside: graphql-ruby  | `visible?` on the member                                   | yes / yes                             | –                                       | validation error, "that member doesn't exist"                                                  | [docs](https://graphql-ruby.org/guides/authorization/visibility_md.html)                                                                                                                                                                                                                                                                                                                      | read          |
| Outside: Hono          | middleware on a route group                                | – / yes                               | –                                       | `HTTPException` 401 or 403 with `WWW-Authenticate`                                             | [index.ts L143](https://github.com/honojs/hono/blob/4e045df87f25992af6ec0be559f1e372ca10a382/src/middleware/bearer-auth/index.ts#L143)                                                                                                                                                                                                                                                        | read          |

Majority: of the 11 MCP tools that ship a rule (all but Go, superset, mcp-handler and mcp-use), 9 hide and refuse; a predicate or a declared requirement sits on the item or its group. Five answer as "not found" (mcp-go, xmcp, sentry, Effect, fastmcp in an ambiguous wording); langfuse does so for unavailable tools only.
Outliers: the TS SDK's `scopeChallenge` and mcp-ts-core refuse without hiding; C# and MCP-Nest say "forbidden"; four gate tools only (langfuse, sentry, Mastra, MCP-Nest).
Type narrowing: none that follows from the rule was seen in the handler types of the MCP tools. langfuse types every handler with an `AuthorizedServerContext`, by a cast. Effect gets close: middleware provides a typed `CurrentUser` service, but `visibility` itself returns a boolean.
Several rules or one: roles and scopes are separate checks in fastmcp ("Roles are not scopes and cannot be requested through OAuth", [authorization.py L110](https://github.com/jlowin/fastmcp/blob/cbd0fbe9544985c55282c279ed64cd4fdae57789/fastmcp_slim/fastmcp/utilities/authorization.py#L110)) and in MCP-Nest. No leader ships ranked audiences.

### Ways a per-caller list goes wrong

| #   | Failure                                                                                                                                                                                                               | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Proof                         |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| 1   | Hide only: the hidden item still runs                                                                                                                                                                                 | tmcp `enabled`, prior probe: "ADMIN DATA"                                                                                                                                                                                                                                                                                                                                                                                                                                                   | probed before                 |
| 2   | One kind only: prompts and resources stay open                                                                                                                                                                        | fastmcp for TypeScript, prior probe; mcp-go has no resource filter                                                                                                                                                                                                                                                                                                                                                                                                                          | probed before                 |
| 3   | Refuse only: the caller sees names it may not use                                                                                                                                                                     | `scopeChallenge`, scope.ts                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | probed                        |
| 4   | Side door: `completion/complete` still answers for a hidden prompt                                                                                                                                                    | xmcp and fastmcp close it on purpose: [authorization.py L184](https://github.com/jlowin/fastmcp/blob/cbd0fbe9544985c55282c279ed64cd4fdae57789/fastmcp_slim/fastmcp/server/middleware/authorization.py#L184)                                                                                                                                                                                                                                                                                 | read                          |
| 5   | No caller counts as allowed                                                                                                                                                                                           | `requireScopes` with no `authInfo`, scope.ts                                                                                                                                                                                                                                                                                                                                                                                                                                                | probed                        |
| 6   | A list marked `public` is served to another caller                                                                                                                                                                    | cache.ts; Go fills in `public` when unset: [protocol.go L1294](https://github.com/modelcontextprotocol/go-sdk/blob/efaaa89e081427590ed1b6bb085666495a83c148/mcp/protocol.go#L1294); MCP-Nest warns on it: [mcp.strategy.ts L388](https://github.com/rekog-labs/MCP-Nest/blob/90ad441a6525efcd1b47c9ca46cbd1b04763a5c2/packages/mcp-nest/src/mcp/transport/mcp.strategy.ts#L388)                                                                                                             | probed                        |
| 7   | A `private` list with a positive `ttlMs` outlives a role change, or crosses users in one client                                                                                                                       | cache.ts; Effect documents it: [McpServer.ts L1822](https://github.com/Effect-TS/effect/blob/dae59779ac627a6c5ba76f1f6e9a5977d52aa2ac/packages/effect/src/ai/McpServer.ts#L1822)                                                                                                                                                                                                                                                                                                            | probed                        |
| 8   | Server-side response cache without the caller in its key                                                                                                                                                              | fastmcp keys by token for this reason: [caching.py L764](https://github.com/jlowin/fastmcp/blob/cbd0fbe9544985c55282c279ed64cd4fdae57789/fastmcp_slim/fastmcp/server/middleware/caching.py#L764)                                                                                                                                                                                                                                                                                            | read                          |
| 9   | `listChanged: true` is advertised but a role change sends nothing. The SDK sets it on registration; behind `createMcpHandler` a notice goes out only through `handler.notify`, to open `subscriptions/listen` streams | scope.ts capabilities; [notifications.md L74](https://github.com/modelcontextprotocol/typescript-sdk/blob/09a097deb995baa66467bf044d21b62c1f9a0eef/docs/servers/notifications.md#L74)                                                                                                                                                                                                                                                                                                       | probed (flag), read (sending) |
| 10  | The answer reveals the item: "forbidden", or the SDK's "disabled" against "not found"                                                                                                                                 | [mcp.ts L338](https://github.com/modelcontextprotocol/typescript-sdk/blob/09a097deb995baa66467bf044d21b62c1f9a0eef/packages/server/src/server/mcp.ts#L338)                                                                                                                                                                                                                                                                                                                                  | read                          |
| 11  | The rule is declared but never switched on                                                                                                                                                                            | C# refuses such calls: [AuthorizationCallToolFilterGuardSetup.cs L24](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/src/ModelContextProtocol.AspNetCore/AuthorizationCallToolFilterGuardSetup.cs#L24)                                                                                                                                                                                                                                    | read                          |
| 12  | The rule throws. fastmcp denies; xmcp accepts only `true`; Effect fails the whole list                                                                                                                                | [authorization.py L246](https://github.com/jlowin/fastmcp/blob/cbd0fbe9544985c55282c279ed64cd4fdae57789/fastmcp_slim/fastmcp/utilities/authorization.py#L246); [mcp-authorization.ts L208](https://github.com/basementstudio/xmcp/blob/8dda944f7a93bdca9c266534f8b0231effa5e3d9/packages/xmcp/src/runtime/utils/mcp-authorization.ts#L208); [McpServer.ts L610](https://github.com/Effect-TS/effect/blob/dae59779ac627a6c5ba76f1f6e9a5977d52aa2ac/packages/effect/src/ai/McpServer.ts#L610) | read                          |
| 13  | A transport skips the rule: fastmcp's middleware checks nothing on stdio                                                                                                                                              | [authorization.py L139](https://github.com/jlowin/fastmcp/blob/cbd0fbe9544985c55282c279ed64cd4fdae57789/fastmcp_slim/fastmcp/server/middleware/authorization.py#L139)                                                                                                                                                                                                                                                                                                                       | read                          |

### 2. Call event

| Tool             | Choice                                                      | Level                | Carries input or output?                                                                                      | Source                                                                                                                                                            | Proof  |
| ---------------- | ----------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| C# SDK           | request filters, `next` style, one list per method          | request              | the filter decides                                                                                            | [filters.md L411](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/docs/concepts/filters.md#L411)                 | read   |
| Go SDK           | `AddReceivingMiddleware`, "request logging and metrics"     | request              | the middleware decides                                                                                        | [server.go L2145](https://github.com/modelcontextprotocol/go-sdk/blob/efaaa89e081427590ed1b6bb085666495a83c148/mcp/server.go#L2145)                               | read   |
| mcp-go           | `Hooks` (before any, success, error) and handler middleware | request, and handler | yes, `message any, result any`                                                                                | [hooks.go L29](https://github.com/mark3labs/mcp-go/blob/47bf7a57871699750e84531d1e30dc5074693fbe/server/hooks.go#L29)                                             | read   |
| fastmcp (Python) | middleware classes, a ready `TimingMiddleware`              | request              | not checked                                                                                                   | [timing.py L10](https://github.com/jlowin/fastmcp/blob/cbd0fbe9544985c55282c279ed64cd4fdae57789/fastmcp_slim/fastmcp/server/middleware/timing.py#L10)             | read   |
| TS SDK v2        | `use(method, …)`, and `openTelemetry: true`                 | request              | spans: no arguments or results                                                                                | [opentelemetry.md L122](https://github.com/modelcontextprotocol/typescript-sdk/blob/09a097deb995baa66467bf044d21b62c1f9a0eef/docs/advanced/opentelemetry.md#L122) | probed |
| mcp-use, xmcp    | method middleware (`mcp:tools/call`)                        | request              | the middleware decides                                                                                        | [middleware.mdx L87](https://github.com/mcp-use/mcp-use/blob/d514bd712f78d0d6d06e433943a708991141a1ce/docs/typescript/server/middleware.mdx#L87)                  | read   |
| mcp-handler      | `onEvent` option                                            | HTTP request         | yes, `parameters`; no tool name of its own; status is `response.ok`, so an `isError` result counts as success | [mcp-api-handler.ts L199](https://github.com/vercel/mcp-handler/blob/42c523f5d4e9c1dddc090b47f4409500efb06492/src/handler/mcp-api-handler.ts#L199)                | read   |
| superset         | one emitter per server                                      | handler              | yes, `result`                                                                                                 | [define-tool.ts L52](https://github.com/superset-sh/superset/blob/aa8b84dbacfce6c1ce42e6a93e4478b1a0d5d99e/packages/mcp/src/define-tool.ts#L52)                   | read   |
| umami            | log line in the wrapper: tool, ok, durationMs               | handler              | no                                                                                                            | [tool.ts L91](https://github.com/umami-software/umami/blob/71b7be542490e6b7b342e4cf6873af592fbc1833/packages/mcp/src/lib/tool.ts#L91)                             | read   |
| langfuse         | own span with `mcp.outcome`                                 | around the handler   | no arguments in the part read                                                                                 | [run-mcp-tool.ts L58](https://github.com/langfuse/langfuse/blob/55f7e1053b71db24a712d01f58a1ace1cd9585d0/web/src/features/mcp/core/run-mcp-tool.ts#L58)           | read   |

Majority: every SDK and framework in the table offers request-level middleware; app code wraps the handler.
Outliers: mcp-handler reports the HTTP exchange; no surveyed tool uses `node:diagnostics_channel`. superset's per-server emitter is the closest to a listener on the group.

#### What each option sees, SDK 2.6.0

| Case                                   | (a) spans                             | (b) `use`              | (c) channel wrap                                        | (d) listener wrap   |
| -------------------------------------- | ------------------------------------- | ---------------------- | ------------------------------------------------------- | ------------------- |
| ok                                     | ok                                    | ok                     | ok                                                      | ok                  |
| input refused                          | `tool_error`                          | tool-error             | **nothing**                                             | **nothing**         |
| output refused                         | `tool_error`                          | tool-error             | **`ok`, wrong**                                         | **`ok`, wrong**     |
| handler throws (tool)                  | `tool_error`                          | tool-error             | error                                                   | error               |
| handler returns `isError`              | `tool_error`                          | tool-error             | tool-error                                              | tool-error          |
| throw told from returned error         | no                                    | no                     | yes                                                     | yes                 |
| unknown tool, prompt or resource       | code -32602, not flagged as an error  | throws -32602          | **nothing**                                             | **nothing**         |
| prompt with bad arguments              | code -32602                           | throws -32602          | **nothing**                                             | **nothing**         |
| prompt or resource throws              | -32603                                | throws, original error | error                                                   | error               |
| refused by `scopeChallenge` (HTTP 403) | nothing                               | nothing                | nothing (not run: handler never reached)                | nothing (same)      |
| two servers in one process             | mixed: no server name                 | apart, per instance    | mixed: one global channel, apart only by a field we add | apart, per instance |
| stability                              | option documented, names experimental | experimental           | Node marks `tracingChannel` stable; the wrap is ours    | ours                |

#### Overhead

Node 26.15.0, AMD Ryzen 9 9950X (32 threads), SDK server and client 2.6.0, protocol 2025-11-25, in-memory transport, no-op tool with a one-field zod input. Paired run: all five servers in one process, one call of each per round in rotating order, 3,000 warm-up and 10,000 measured calls each, repeated in 9 processes. Microseconds, round trip including the client.

| Option                                    | median | p95  | added median (range over 9 runs) | added p95 (range)  |
| ----------------------------------------- | ------ | ---- | -------------------------------- | ------------------ |
| bare                                      | 8.74   | 16.0 | –                                | –                  |
| (a) spans, processor that reads each span | 12.38  | 23.8 | +3.65 (3.24 to 3.98)             | +7.8 (6.4 to 10.0) |
| (b) `use`                                 | 9.28   | 17.2 | +0.59 (0.47 to 0.63)             | +1.2 (1.0 to 1.6)  |
| (c) channel, one subscriber               | 9.26   | 16.9 | +0.53 (0.48 to 0.57)             | +1.2 (0.9 to 1.6)  |
| (d) listener                              | 8.98   | 16.5 | +0.25 (0.22 to 0.27)             | +0.5 (0.3 to 0.7)  |

Caveats: other work kept the machine at a load of 150 to 215 on 32 threads. Two earlier runs with one process per option (wall clock, then thread CPU time) were too noisy to rank b, c, d and bare; both put spans with a processor slowest, and I trust the paired run only. Sharing a process also shares compiled code between options. The reporter only counts, so a real log write is not included. Spans went to a no-export processor; an exporter adds more. Prompts, resources, HTTP and concurrency were not timed.

### 3. Errors and results

| Tool             | For the author                                                        | Thrown message to the client                                               | Error hook                                              | Source                                                                                                                                                                                                                                                                                   | Proof  |
| ---------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| TS SDK v2        | return `isError`, or throw; `ProtocolError` for prompts and resources | verbatim, tool result `isError`; prompt and resource -32603, also verbatim | none for tool throws; asked for in issues 3304 and 2879 | [mcp.ts L367](https://github.com/modelcontextprotocol/typescript-sdk/blob/09a097deb995baa66467bf044d21b62c1f9a0eef/packages/server/src/server/mcp.ts#L367)                                                                                                                               | probed |
| C# SDK           | throw `McpException` to show a message                                | masked: "An error occurred invoking 'x'." unless `McpException`            | filters                                                 | [McpServerImpl.cs L1808](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/src/ModelContextProtocol.Core/Server/McpServerImpl.cs#L1808)                                                                                                   | read   |
| Go SDK           | return `error`; `jsonrpc.Error` for a protocol error                  | verbatim                                                                   | middleware                                              | [server.go L456](https://github.com/modelcontextprotocol/go-sdk/blob/efaaa89e081427590ed1b6bb085666495a83c148/mcp/server.go#L456)                                                                                                                                                        | read   |
| fastmcp (Python) | `ToolError`, `ResourceError`, `PromptError`                           | verbatim with a prefix; masked with `mask_error_details`                   | `ErrorHandlingMiddleware`                               | [server.py L1950](https://github.com/jlowin/fastmcp/blob/cbd0fbe9544985c55282c279ed64cd4fdae57789/fastmcp_slim/fastmcp/server/server.py#L1950)                                                                                                                                           | read   |
| mcp-go           | return value or `error`                                               | not checked                                                                | `OnError` hook                                          | [hooks.go L68](https://github.com/mark3labs/mcp-go/blob/47bf7a57871699750e84531d1e30dc5074693fbe/server/hooks.go#L68)                                                                                                                                                                    | read   |
| Effect           | typed failures of the tool                                            | unexpected failure: "Internal error", reported apart                       | error reporter                                          | [McpServer.ts L849](https://github.com/Effect-TS/effect/blob/dae59779ac627a6c5ba76f1f6e9a5977d52aa2ac/packages/effect/src/ai/McpServer.ts#L849)                                                                                                                                          | read   |
| mcp-use          | helpers `text`, `object`, `error`                                     | not checked                                                                | middleware                                              | [response-helpers.ts L284](https://github.com/mcp-use/mcp-use/blob/d514bd712f78d0d6d06e433943a708991141a1ce/libraries/typescript/packages/server/src/response-helpers.ts#L284)                                                                                                           | read   |
| langfuse         | throw app errors                                                      | mapped by class; unknown: "An unexpected error occurred."                  | formatter at the boundary                               | [error-formatting.ts L115](https://github.com/langfuse/langfuse/blob/55f7e1053b71db24a712d01f58a1ace1cd9585d0/web/src/features/mcp/core/error-formatting.ts#L115)                                                                                                                        | read   |
| sentry-mcp       | throw typed errors                                                    | formatted by class, returned as `isError`                                  | formatter at the boundary                               | [server.ts L641](https://github.com/getsentry/sentry-mcp/blob/33288d3efa85d654970bba7dc13a613c21bcdfcc/packages/mcp-core/src/server.ts#L641)                                                                                                                                             | read   |
| superset, umami  | return plain data; the wrapper builds the result                      | superset verbatim; umami "Error (code): message"                           | none                                                    | [define-tool.ts L181](https://github.com/superset-sh/superset/blob/aa8b84dbacfce6c1ce42e6a93e4478b1a0d5d99e/packages/mcp/src/define-tool.ts#L181), [tool.ts L45](https://github.com/umami-software/umami/blob/71b7be542490e6b7b342e4cf6873af592fbc1833/packages/mcp/src/lib/tool.ts#L45) | read   |
| mcp-ts-core      | `McpError` with codes and factories                                   | not checked                                                                | none found                                              | [errors.ts L75](https://github.com/cyanheads/mcp-ts-core/blob/267132ac36565ce4cd2324e73069b6b540a7783a/src/types-global/errors.ts#L75)                                                                                                                                                   | read   |

Majority: a throw becomes an `isError` result, and apps let handlers return plain data and build the result in the wrapper.
Outliers on masking: C#, Effect and langfuse mask by default; fastmcp by a setting; the TS SDK, Go and superset do not. So the decided rule (no error class, hook or masking) matches the SDK it sits on and Go, and differs from C#, Effect and langfuse. I report that and do not reopen it.

## Conflicts

- Cost of `use`, channel and listener against bare: the one-process-per-option runs give between -0.6 and +2.4 µs; the paired run gives +0.25 to +0.59. Trusted: the paired run, because its range over 9 runs is narrower than the differences it reports from bare.
- Default `cacheScope`: Go fills in `public`; the TS SDK and C# fill in `private` ([McpServerImpl.cs L1959](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/src/ModelContextProtocol.Core/Server/McpServerImpl.cs#L1959)). Both follow the spec, where absent means public but the server must send a value.
- Error text: the SDK docs say spans do not record tool arguments; that holds, but they do record resource URIs, which are the input of a read. Both are in the docs and in the probe.

## Not a fit and dead ends

- Spans as the only call event — no server name, no throw/return difference, resource URIs in the data, and the host must install an OpenTelemetry SDK. Still useful beside a push event (2026-12-24).
- mcp-handler's `onEvent` as a model — reports the HTTP exchange and carries parameters.

## My opinion (not a finding)

- One rule, three effects (list, use, completion), answered as "not found", with no caller meaning denied, is the majority design made complete. Leave `scopeChallenge` to the host as a separate step for OAuth scopes, because it needs the item to stay visible.
- For the event, request-level `use` for coverage plus a small mark set by the handler wrap would tell a throw from a returned error. I did not build or measure that pair (unproven). Keep `use` behind one internal function, because pull 3427, if merged, renames it.
- Unknown names reach the event from the client, so a metric label needs a guard; the SDK's own metrics keep only recognised names.

## Terms

- Scope challenge: an HTTP 403 that tells the client which OAuth scopes to ask for next, so it can sign in again and retry.
- `cacheScope`: like `Cache-Control: public` or `private`, on an MCP list.
- Request middleware: Hono-style `(request, ctx, next)` around a JSON-RPC method; handler wrap: a function around your own callback, inside the SDK's validation.
- FGA: fine-grained authorization, a separate service that answers "may this user do this to that object".
- Tracing channel: Node's built-in publish and subscribe for the start, end and error of a call.
- p95: 95 of 100 calls were at least this fast.

## Searched

- Read in part, at these commits:
  - cyanheads/mcp-ts-core at 267132ac3656
  - modelcontextprotocol/csharp-sdk at 0dd2cf46329d
  - modelcontextprotocol/go-sdk at efaaa89e0814
  - modelcontextprotocol/typescript-sdk at 09a097deb995
  - mcp-use/mcp-use at d514bd712f78
  - basementstudio/xmcp at 8dda944f7a93
  - mark3labs/mcp-go at 47bf7a578716
  - modelcontextprotocol/modelcontextprotocol at fb2bcf7ed6be
  - rekog-labs/MCP-Nest at 90ad441a6525
  - jlowin/fastmcp at cbd0fbe95449
  - getsentry/sentry-mcp at 33288d3efa85
  - vercel/mcp-handler at 42c523f5d4e9
  - langfuse/langfuse at 55f7e1053b71
  - superset-sh/superset at aa8b84dbacfc
  - umami-software/umami at 71b7be542490
  - Effect-TS/effect at dae59779ac62
  - mastra-ai/mastra at a87cc350f154
  - honojs/hono at 4e045df87f25
- Backlog: `items list --query mcp` (#10096 is this package); no MCP entry in `conditions list --kind decision`. `git log --grep=mcp` in deepagents: client side only.
- Issues and pulls: 8 queries on the TypeScript SDK repo and 4 on the spec repo (middleware, scopeChallenge, per-user lists, openTelemetry, visibility, masking, list_changed; SEPs on filtering, middleware, per-tool scopes).
- Searched and absent: `ResourceFilter` in mcp-go's Go files; `PromptScopes`, `ResourceScopes` in MCP-Nest's `packages/mcp-nest/src`; `fga` and `authoriz` on a prompt or resource handler in Mastra's `packages/mcp/src/server/server.ts`; a list filter in mcp-ts-core (`def.auth`, `hidden`, `listed` in `src/mcp-server`); `cacheScope` in the C# `AspNetCore` project; `diagnostics_channel` was not searched by word in every repo, only not met in the files read.
- Failed: `gh api` for tRPC `www/docs/server/authorization.md`, 404; fallback: the docs page. `graphql-ruby.org/authorization/visibility.html` returned a redirect notice; fallback: its new address.
- Not run: any leader's server except the SDK. No long-running server started; nothing written to a repo.

## Open

- Will pull 3427 merge, and in which release? — next probe: `gh pr view 3427 -R modelcontextprotocol/typescript-sdk`.
- Can `use` plus a handler mark report all outcomes, and at what cost? — next probe: add an option `b+mark` to `options.ts` and run `cases.ts` and `bench-paired.ts`.
- What do Claude's own clients do with a positive `ttlMs`? — next probe: read the request log of a test server with a 60 s hint.

Scripts and raw output were in the probe's scratch folder; copies follow.

## Script options.ts

<!-- prettier-ignore -->
```ts
import { AsyncLocalStorage } from 'node:async_hooks';
import { tracingChannel } from 'node:diagnostics_channel';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-node';
import { z } from 'zod';

export type Event = { server: string; kind: string; name: string; ms: number; outcome: string };
export type Report = (e: Event) => void;
export type Option = 'bare' | 'a-otel-unregistered' | 'a-otel-processor' | 'b-use' | 'c-channel' | 'c-channel-idle' | 'd-listener';
type Ctx = { server: string; kind: string; name: string; start?: number; outcome?: string };
export const channel = tracingChannel<Ctx>('bench:mcp');
const KIND = { 'tools/call': 'tool', 'prompts/get': 'prompt', 'resources/read': 'resource' } as const;
const outcomeOf = (r: any) => (r?.isError ? 'tool-error' : 'ok');

/** process-wide set-up of an option; report gets every event */
export function install(option: Option, report: Report) {
  if (option === 'a-otel-processor') {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [{
      onStart() {}, async forceFlush() {}, async shutdown() {},
      onEnd(span) {
        const a = span.attributes, m = a['mcp.method.name'] as keyof typeof KIND;
        if (!(m in KIND)) return;
        report({ server: '(no server attribute)', kind: KIND[m], name: String(a['gen_ai.tool.name'] ?? a['gen_ai.prompt.name'] ?? a['mcp.resource.uri'] ?? '(none)'),
          ms: span.duration[0] * 1e3 + span.duration[1] / 1e6,
          outcome: a['error.type'] ? `error.type=${a['error.type']}` : a['rpc.response.status_code'] ? `code=${a['rpc.response.status_code']}` : 'ok' });
      } }] }));
  }
  if (option === 'c-channel') channel.subscribe({
    start(c) { c.start = performance.now(); }, end() {}, asyncStart() {},
    error(c) { c.outcome = 'error'; },
    asyncEnd(c) { report({ server: c.server, kind: c.kind, name: c.name, ms: performance.now() - c.start!, outcome: c.outcome ?? outcomeOf((c as any).result) }); },
  });
}

/** wraps a handler at registration */
function wrap(option: Option, server: string, kind: string, name: string, report: Report, fn: (...a: any[]) => Promise<any>) {
  if (option === 'c-channel' || option === 'c-channel-idle') return (...a: any[]) => channel.tracePromise(() => fn(...a), { server, kind, name });
  if (option === 'd-listener') return async (...a: any[]) => {
    const t = performance.now(); let outcome = 'error';
    try { const r = await fn(...a); outcome = outcomeOf(r); return r; }
    finally { report({ server, kind, name, ms: performance.now() - t, outcome }); }
  };
  return fn;
}

export function build(option: Option, name: string, report: Report) {
  const s = new McpServer({ name, version: '1' }, { openTelemetry: option.startsWith('a-') });
  const tool = (n: string, cfg: any, fn: any) => s.registerTool(n, cfg, wrap(option, name, 'tool', n, report, fn) as any);
  tool('noop', { description: 'x', inputSchema: z.object({ a: z.string() }) }, async () => ({ content: [] }));
  tool('badout', { description: 'x', outputSchema: z.object({ n: z.number() }) }, async () => ({ content: [], structuredContent: { n: 'x' } }));
  tool('throws', { description: 'x' }, async () => { throw new Error('secret db name X'); });
  tool('returns-error', { description: 'x' }, async () => ({ isError: true, content: [] }));
  s.registerPrompt('p', { description: 'x', argsSchema: z.object({ q: z.string() }) }, wrap(option, name, 'prompt', 'p', report, async () => ({ messages: [] })) as any);
  s.registerPrompt('p-throws', { description: 'x' }, wrap(option, name, 'prompt', 'p-throws', report, async () => { throw new Error('secret db name P'); }) as any);
  s.registerResource('r', 'test://r', {}, wrap(option, name, 'resource', 'r', report, async () => ({ contents: [{ uri: 'test://r', text: '' }] })) as any);
  s.registerResource('r-throws', 'test://r-throws', {}, wrap(option, name, 'resource', 'r-throws', report, async () => { throw new Error('secret db name R'); }) as any);
  if (option === 'b-use') for (const m of Object.keys(KIND) as (keyof typeof KIND)[]) s.server.use(m, async (req, ctx, next) => {
    const t = performance.now(); let outcome = 'error';
    try { const r = await next(req, ctx); outcome = outcomeOf(r); return r; }
    catch (e: any) { outcome = `throw code=${e.code ?? 'none'}`; throw e; }
    finally { const p = req.params as any; report({ server: name, kind: KIND[m], name: p?.name ?? p?.uri, ms: performance.now() - t, outcome }); }
  });
  return s;
}
export async function connect(s: McpServer) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'c', version: '1' });
  await Promise.all([s.connect(b as any), client.connect(a)]);
  return client;
}
```

## Script cases.ts

<!-- prettier-ignore -->
```ts
import { build, connect, install, type Event, type Option } from './options.ts';
setTimeout(() => process.exit(9), 30_000).unref();
const option = process.argv[2] as Option;
const events: Event[] = [];
const report = (e: Event) => { events.push(e); };
install(option, report);
const c = await connect(build(option, 'one', report)); const c2 = await connect(build(option, 'two', report));
console.log(`\n## ${option}  (protocol ${c.getNegotiatedProtocolVersion()})`);
const t = async (label: string, p: Promise<any>) => {
  const wire = await p.then((r) => (r.isError ? `isError ${JSON.stringify(r.content?.[0]?.text ?? '')}` : 'result'), (e) => `rejected ${e.code} ${JSON.stringify(e.message)}`);
  await new Promise((r) => setTimeout(r, 5));
  console.log(label.padEnd(18), '| wire:', wire.slice(0, 95).padEnd(95), '| event:', events.splice(0).map((e) => `${e.kind} ${e.name} ${e.outcome} [${e.server}]`).join(' ; ') || 'NONE');
};
await t('ok', c.callTool({ name: 'noop', arguments: { a: 'x' } }));
await t('invalid input', c.callTool({ name: 'noop', arguments: {} }));
await t('invalid output', c.callTool({ name: 'badout' }));
await t('throws', c.callTool({ name: 'throws' }));
await t('returns isError', c.callTool({ name: 'returns-error' }));
await t('unknown tool', c.callTool({ name: 'nope' }));
await t('prompt ok', c.getPrompt({ name: 'p', arguments: { q: 'x' } }));
await t('prompt bad args', c.getPrompt({ name: 'p', arguments: {} }));
await t('prompt throws', c.getPrompt({ name: 'p-throws' }));
await t('unknown prompt', c.getPrompt({ name: 'nope' }));
await t('resource ok', c.readResource({ uri: 'test://r' }));
await t('resource throws', c.readResource({ uri: 'test://r-throws' }));
await t('unknown resource', c.readResource({ uri: 'test://nope' }));
await t('other server', c2.callTool({ name: 'noop', arguments: { a: 'x' } }));
process.exit(0);
```

## Output of cases.ts

<!-- prettier-ignore -->
```text
## a-otel-processor  (protocol 2025-11-25)
ok                 | wire: result                                                                                          | event: tool noop ok [(no server attribute)]
invalid input      | wire: isError "Input validation error: Invalid arguments for tool noop: a: Invalid input: expected st | event: tool noop error.type=tool_error [(no server attribute)]
invalid output     | wire: isError "Output validation error: Invalid structured content for tool badout: n: Invalid input: | event: tool badout error.type=tool_error [(no server attribute)]
throws             | wire: isError "secret db name X"                                                                      | event: tool throws error.type=tool_error [(no server attribute)]
returns isError    | wire: isError ""                                                                                      | event: tool returns-error error.type=tool_error [(no server attribute)]
unknown tool       | wire: rejected -32602 "Tool nope not found"                                                           | event: tool nope code=-32602 [(no server attribute)]
prompt ok          | wire: result                                                                                          | event: prompt p ok [(no server attribute)]
prompt bad args    | wire: rejected -32602 "Invalid arguments for prompt p: q: Invalid input: expected string, received un | event: prompt p code=-32602 [(no server attribute)]
prompt throws      | wire: rejected -32603 "secret db name P"                                                              | event: prompt p-throws error.type=-32603 [(no server attribute)]
unknown prompt     | wire: rejected -32602 "Prompt nope not found"                                                         | event: prompt nope code=-32602 [(no server attribute)]
resource ok        | wire: result                                                                                          | event: resource test://r ok [(no server attribute)]
resource throws    | wire: rejected -32603 "secret db name R"                                                              | event: resource test://r-throws error.type=-32603 [(no server attribute)]
unknown resource   | wire: rejected -32602 "Resource not found: test://nope"                                               | event: resource test://nope code=-32602 [(no server attribute)]
other server       | wire: result                                                                                          | event: tool noop ok [(no server attribute)]

## b-use  (protocol 2025-11-25)
ok                 | wire: result                                                                                          | event: tool noop ok [one]
invalid input      | wire: isError "Input validation error: Invalid arguments for tool noop: a: Invalid input: expected st | event: tool noop tool-error [one]
invalid output     | wire: isError "Output validation error: Invalid structured content for tool badout: n: Invalid input: | event: tool badout tool-error [one]
throws             | wire: isError "secret db name X"                                                                      | event: tool throws tool-error [one]
returns isError    | wire: isError ""                                                                                      | event: tool returns-error tool-error [one]
unknown tool       | wire: rejected -32602 "Tool nope not found"                                                           | event: tool nope throw code=-32602 [one]
prompt ok          | wire: result                                                                                          | event: prompt p ok [one]
prompt bad args    | wire: rejected -32602 "Invalid arguments for prompt p: q: Invalid input: expected string, received un | event: prompt p throw code=-32602 [one]
prompt throws      | wire: rejected -32603 "secret db name P"                                                              | event: prompt p-throws throw code=none [one]
unknown prompt     | wire: rejected -32602 "Prompt nope not found"                                                         | event: prompt nope throw code=-32602 [one]
resource ok        | wire: result                                                                                          | event: resource test://r ok [one]
resource throws    | wire: rejected -32603 "secret db name R"                                                              | event: resource test://r-throws throw code=none [one]
unknown resource   | wire: rejected -32602 "Resource not found: test://nope"                                               | event: resource test://nope throw code=-32602 [one]
other server       | wire: result                                                                                          | event: tool noop ok [two]

## c-channel  (protocol 2025-11-25)
ok                 | wire: result                                                                                          | event: tool noop ok [one]
invalid input      | wire: isError "Input validation error: Invalid arguments for tool noop: a: Invalid input: expected st | event: NONE
invalid output     | wire: isError "Output validation error: Invalid structured content for tool badout: n: Invalid input: | event: tool badout ok [one]
throws             | wire: isError "secret db name X"                                                                      | event: tool throws error [one]
returns isError    | wire: isError ""                                                                                      | event: tool returns-error tool-error [one]
unknown tool       | wire: rejected -32602 "Tool nope not found"                                                           | event: NONE
prompt ok          | wire: result                                                                                          | event: prompt p ok [one]
prompt bad args    | wire: rejected -32602 "Invalid arguments for prompt p: q: Invalid input: expected string, received un | event: NONE
prompt throws      | wire: rejected -32603 "secret db name P"                                                              | event: prompt p-throws error [one]
unknown prompt     | wire: rejected -32602 "Prompt nope not found"                                                         | event: NONE
resource ok        | wire: result                                                                                          | event: resource r ok [one]
resource throws    | wire: rejected -32603 "secret db name R"                                                              | event: resource r-throws error [one]
unknown resource   | wire: rejected -32602 "Resource not found: test://nope"                                               | event: NONE
other server       | wire: result                                                                                          | event: tool noop ok [two]

## d-listener  (protocol 2025-11-25)
ok                 | wire: result                                                                                          | event: tool noop ok [one]
invalid input      | wire: isError "Input validation error: Invalid arguments for tool noop: a: Invalid input: expected st | event: NONE
invalid output     | wire: isError "Output validation error: Invalid structured content for tool badout: n: Invalid input: | event: tool badout ok [one]
throws             | wire: isError "secret db name X"                                                                      | event: tool throws error [one]
returns isError    | wire: isError ""                                                                                      | event: tool returns-error tool-error [one]
unknown tool       | wire: rejected -32602 "Tool nope not found"                                                           | event: NONE
prompt ok          | wire: result                                                                                          | event: prompt p ok [one]
prompt bad args    | wire: rejected -32602 "Invalid arguments for prompt p: q: Invalid input: expected string, received un | event: NONE
prompt throws      | wire: rejected -32603 "secret db name P"                                                              | event: prompt p-throws error [one]
unknown prompt     | wire: rejected -32602 "Prompt nope not found"                                                         | event: NONE
resource ok        | wire: result                                                                                          | event: resource r ok [one]
resource throws    | wire: rejected -32603 "secret db name R"                                                              | event: resource r-throws error [one]
unknown resource   | wire: rejected -32602 "Resource not found: test://nope"                                               | event: NONE
other server       | wire: result                                                                                          | event: tool noop ok [two]
```

## Script bench-paired.ts

<!-- prettier-ignore -->
```ts
// All options in one process, one call of each per round in rotating order, so machine noise hits all alike. 10k calls each.
import { build, connect, install, type Option } from './options.ts';
setTimeout(() => { console.log('TIMEOUT'); process.exit(9); }, 60_000).unref();
const O: Option[] = ['bare', 'a-otel-processor', 'b-use', 'c-channel', 'd-listener'], WARM = 3000, N = 10_000;
const seen: Record<string, number> = {};
install('a-otel-processor', () => { seen.otel = (seen.otel ?? 0) + 1; }); install('c-channel', () => { seen.channel = (seen.channel ?? 0) + 1; });
const clients = []; for (const o of O) clients.push(await connect(build(o, o, () => { seen[o] = (seen[o] ?? 0) + 1; })));
const d = O.map(() => new Float64Array(N)), req = { name: 'noop', arguments: { a: 'x' } };
for (let i = -WARM; i < N; i++) for (let k = 0; k < O.length; k++) { const j = (i + WARM + k) % O.length; const t = performance.now(); await clients[j]!.callTool(req); if (i >= 0) d[j]![i] = performance.now() - t; }
const q = (a: Float64Array, p: number) => a.toSorted()[Math.floor(a.length * p)]! * 1e3;
console.log(JSON.stringify(Object.fromEntries(O.map((o, j) => [o, { p50: +q(d[j]!, .5).toFixed(2), p95: +q(d[j]!, .95).toFixed(1) }]))), JSON.stringify(seen));
process.exit(0);
```

## Output of bench-paired.ts, 9 processes

<!-- prettier-ignore -->
```text
{"bare":{"p50":8.56,"p95":13.8},"a-otel-processor":{"p50":12.38,"p95":20.8},"b-use":{"p50":9.19,"p95":15},"c-channel":{"p50":9.11,"p95":14.9},"d-listener":{"p50":8.81,"p95":14.2}} {"otel":13000,"b-use":13000,"channel":13000,"d-listener":13000}
{"bare":{"p50":8.39,"p95":13.1},"a-otel-processor":{"p50":11.63,"p95":19.5},"b-use":{"p50":8.86,"p95":14.1},"c-channel":{"p50":8.89,"p95":14.2},"d-listener":{"p50":8.61,"p95":13.5}} {"otel":13000,"b-use":13000,"channel":13000,"d-listener":13000}
{"bare":{"p50":8.41,"p95":13.5},"a-otel-processor":{"p50":11.79,"p95":20.5},"b-use":{"p50":8.94,"p95":14.6},"c-channel":{"p50":8.89,"p95":14.6},"d-listener":{"p50":8.66,"p95":14}} {"otel":13000,"b-use":13000,"channel":13000,"d-listener":13000}
{"bare":{"p50":8.74,"p95":14.4},"a-otel-processor":{"p50":12.13,"p95":21.9},"b-use":{"p50":9.28,"p95":15.6},"c-channel":{"p50":9.26,"p95":15.6},"d-listener":{"p50":8.98,"p95":14.8}} {"otel":13000,"b-use":13000,"channel":13000,"d-listener":13000}
{"bare":{"p50":9.08,"p95":17.2},"a-otel-processor":{"p50":12.74,"p95":26.1},"b-use":{"p50":9.67,"p95":18.5},"c-channel":{"p50":9.65,"p95":18.4},"d-listener":{"p50":9.34,"p95":17.5}} {"otel":13000,"b-use":13000,"channel":13000,"d-listener":13000}
{"bare":{"p50":9.3,"p95":16.6},"a-otel-processor":{"p50":13.1,"p95":25.9},"b-use":{"p50":9.9,"p95":18.2},"c-channel":{"p50":9.86,"p95":18.1},"d-listener":{"p50":9.57,"p95":17.3}} {"otel":13000,"b-use":13000,"channel":13000,"d-listener":13000}
{"bare":{"p50":8.72,"p95":16},"a-otel-processor":{"p50":12.3,"p95":23.8},"b-use":{"p50":9.25,"p95":17.2},"c-channel":{"p50":9.23,"p95":16.9},"d-listener":{"p50":8.95,"p95":16.5}} {"otel":13000,"b-use":13000,"channel":13000,"d-listener":13000}
{"bare":{"p50":9.39,"p95":17.3},"a-otel-processor":{"p50":13.04,"p95":25.8},"b-use":{"p50":9.99,"p95":18.6},"c-channel":{"p50":9.92,"p95":18.6},"d-listener":{"p50":9.66,"p95":17.8}} {"otel":13000,"b-use":13000,"channel":13000,"d-listener":13000}
{"bare":{"p50":9.57,"p95":17.4},"a-otel-processor":{"p50":13.55,"p95":27.4},"b-use":{"p50":10.2,"p95":19},"c-channel":{"p50":10.14,"p95":19},"d-listener":{"p50":9.8,"p95":18.1}} {"otel":13000,"b-use":13000,"channel":13000,"d-listener":13000}
```

## Output of bench.ts, one process per option, wall clock (noisy)

<!-- prettier-ignore -->
```text
bare                 runs 7 p50 19.2 [18.3-19.9] +0.0 | p95 54 [50.1-287.4] +0.0 | events 0
a-otel-unregistered  runs 7 p50 21.3 [20.3-22.6] +2.1 | p95 78.2 [44.5-229] +24.2 | events 0
a-otel-processor     runs 7 p50 25.5 [24.3-27.6] +6.3 | p95 105 [46.6-707.6] +51.0 | events 10000
b-use                runs 7 p50 20.2 [18.5-22.5] +1.0 | p95 56.9 [40.8-262.6] +2.9 | events 10000
c-channel-idle       runs 7 p50 18.8 [17.4-20.9] +-0.4 | p95 95.5 [35.2-201.9] +41.5 | events 0
c-channel            runs 7 p50 20.2 [18.9-20.7] +1.0 | p95 143.7 [36.9-579.6] +89.7 | events 10000
d-listener           runs 7 p50 19.7 [18.8-21] +0.5 | p95 151 [39.2-316.9] +97.0 | events 10000
```

## Output of bench-cpu2.ts, one process per option, thread CPU time (noisy)

<!-- prettier-ignore -->
```text
bare                 runs 7 p50 19.2 [14.1-28.5] +0.0 | p95 28.7 [18.9-37.8] +0.0 | events 0
a-otel-unregistered  runs 7 p50 19.9 [19.6-29.2] +0.7 | p95 38.2 [32.8-44.8] +9.5 | events 0
a-otel-processor     runs 7 p50 30.1 [24.8-40.5] +10.9 | p95 46.1 [35.2-76.5] +17.4 | events 20000
b-use                runs 7 p50 21.6 [19.5-31.7] +2.4 | p95 33.4 [27.5-49.2] +4.7 | events 20000
c-channel-idle       runs 7 p50 20.6 [17.8-29.7] +1.4 | p95 31.7 [29.5-41.8] +3.0 | events 0
c-channel            runs 7 p50 20.1 [17.8-30.1] +0.9 | p95 35.1 [20.3-37.5] +6.4 | events 20000
d-listener           runs 7 p50 18.6 [13.8-25.1] +-0.6 | p95 29.7 [21.9-38] +1.0 | events 20000
```

## Script scope.ts

<!-- prettier-ignore -->
```ts
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { McpServer, createMcpHandler, requireScopes } from '@modelcontextprotocol/server';
import { context, trace } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
setTimeout(() => process.exit(9), 20_000).unref();
const exporter = new InMemorySpanExporter(); trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));
const log: string[] = [];
const h = createMcpHandler(() => {
  const s = new McpServer({ name: 's', version: '1' }, { openTelemetry: true });
  s.registerTool('open', { description: 'x' }, async () => ({ content: [] }));
  s.registerTool('purge', { description: 'x', scopeChallenge: requireScopes('notes:write') }, async () => ({ content: [] }));
  s.registerPrompt('p', { description: 'x', scopeChallenge: requireScopes('notes:write') }, async () => ({ messages: [] }));
  s.server.use('tools/call', async (r, c, n) => { log.push(`use saw ${(r.params as any).name}`); return n(r, c); });
  return s;
}, { legacy: 'stateless', responseMode: 'json' });
for (const mode of [undefined, 'auto'] as const) for (const scopes of [['read'], undefined, ['notes:write']]) {
  const raw: string[] = [];
  const f = async (u: any, i: any) => { const r = await h.fetch(new Request(u, i), scopes ? { authInfo: { token: 't', clientId: 'c', scopes } } : {}); const b = JSON.parse((i.body as string) ?? '{}'); if (/call|get|list/.test(b.method ?? '')) raw.push(`${b.method} ${b.params?.name ?? ''} -> ${r.status} ${r.headers.get('www-authenticate') ?? ''} ${(await r.clone().text()).slice(0, 330)}`); return r; };
  const c = new Client({ name: 'c', version: '1' }, mode ? { versionNegotiation: { mode } } : {});
  await c.connect(new StreamableHTTPClientTransport(new URL('http://x/mcp'), { fetch: f as any }));
  console.log(`\n[${c.getNegotiatedProtocolVersion()}] scopes`, scopes, 'caps', JSON.stringify(c.getServerCapabilities()));
  log.length = 0; exporter.reset();
  await c.listTools(); await c.callTool({ name: 'purge' }).then(() => console.log(' client: ok'), (e) => console.log(' client got', e.constructor.name, e.message.slice(0, 120)));
  raw.forEach((r) => console.log(' ', r)); console.log('  middleware:', log.join() || 'NONE', '| spans:', exporter.getFinishedSpans().map((s) => s.name).join());
  await c.close().catch(() => {});
}
process.exit(0);
```

## Output of scope.ts, shortened

<!-- prettier-ignore -->
```text
[2025-11-25] scopes [ 'read' ] caps {"prompts":{"listChanged":true},"tools":{"listChanged":true}}
 client got InsufficientScopeError Insufficient scope: required "notes:write"
  tools/list  -> 200  event: message
data: {"result":{"tools":[{"name":"open","description":"x","inputSchema":{"type":"object","properties":{}}},{"name":"purge","description":"x","inputSchema":{"type":"object","properties":{}}}]},"jsonrpc":"2.0","id":1}
  tools/call purge -> 403 Bearer error="insufficient_scope", error_description="Insufficient scope", scope="notes:write" {"error":"insufficient_scope","error_description":"Insufficient scope"}
  middleware: NONE | spans: tools/list
[2025-11-25] scopes undefined caps {"prompts":{"listChanged":true},"tools":{"listChanged":true}}
 client: ok
  tools/list  -> 200  event: message
data: {"result":{"tools":[{"name":"open","description":"x","inputSchema":{"type":"object","properties":{}}},{"name":"purge","description":"x","inputSchema":{"type":"object","properties":{}}}]},"jsonrpc":"2.0","id":1}
  tools/call purge -> 200  event: message
data: {"result":{"content":[]},"jsonrpc":"2.0","id":2}
  middleware: use saw purge | spans: tools/list,tools/call purge
[2025-11-25] scopes [ 'notes:write' ] caps {"prompts":{"listChanged":true},"tools":{"listChanged":true}}
 client: ok
  tools/list  -> 200  event: message
data: {"result":{"tools":[{"name":"open","description":"x","inputSchema":{"type":"object","properties":{}}},{"name":"purge","description":"x","inputSchema":{"type":"object","properties":{}}}]},"jsonrpc":"2.0","id":1}
  tools/call purge -> 200  event: message
data: {"result":{"content":[]},"jsonrpc":"2.0","id":2}
  middleware: use saw purge | spans: tools/list,tools/call purge
[2026-07-28] scopes [ 'read' ] caps {"prompts":{"listChanged":true},"tools":{"listChanged":true}}
 client got InsufficientScopeError Insufficient scope: required "notes:write"
  tools/list  -> 200  {"result":{"tools":[{"name":"open","description":"x","inputSchema":{"type":"object","properties":{}}},{"name":"purge","description":"x","inputSchema":{"type":"object","properties":{}}}],"resultType":"complete","ttlMs":0,"cacheScope":"private","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"s","versio
  tools/call purge -> 403 Bearer error="insufficient_scope", error_description="Insufficient scope", scope="notes:write" {"error":"insufficient_scope","error_description":"Insufficient scope"}
  middleware: NONE | spans: tools/list
[2026-07-28] scopes undefined caps {"prompts":{"listChanged":true},"tools":{"listChanged":true}}
 client: ok
  tools/list  -> 200  {"result":{"tools":[{"name":"open","description":"x","inputSchema":{"type":"object","properties":{}}},{"name":"purge","description":"x","inputSchema":{"type":"object","properties":{}}}],"resultType":"complete","ttlMs":0,"cacheScope":"private","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"s","versio
  tools/call purge -> 200  {"result":{"content":[],"resultType":"complete","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"s","version":"1"}}},"jsonrpc":"2.0","id":1}
  middleware: use saw purge | spans: tools/list,tools/call purge
[2026-07-28] scopes [ 'notes:write' ] caps {"prompts":{"listChanged":true},"tools":{"listChanged":true}}
 client: ok
  tools/list  -> 200  {"result":{"tools":[{"name":"open","description":"x","inputSchema":{"type":"object","properties":{}}},{"name":"purge","description":"x","inputSchema":{"type":"object","properties":{}}}],"resultType":"complete","ttlMs":0,"cacheScope":"private","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"s","versio
  tools/call purge -> 200  {"result":{"content":[],"resultType":"complete","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"s","version":"1"}}},"jsonrpc":"2.0","id":1}
  middleware: use saw purge | spans: tools/list,tools/call purge
```

## Script cache.ts

<!-- prettier-ignore -->
```ts
// Does a cached per-caller list reach another caller? One SDK client whose token changes; and two clients sharing one store.
import { Client, StreamableHTTPClientTransport, InMemoryResponseCacheStore } from '@modelcontextprotocol/client';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
setTimeout(() => process.exit(9), 20_000).unref();
for (const hint of [undefined, { ttlMs: 60_000, cacheScope: 'private' }, { ttlMs: 60_000, cacheScope: 'public' }] as const) {
  let lists = 0;
  const h = createMcpHandler(({ authInfo }) => {
    const s = new McpServer({ name: 's', version: '1' }, hint ? { cacheHints: { 'tools/list': hint } } as any : {});
    s.registerTool('open', { description: 'x' }, async () => ({ content: [] }));
    if (authInfo?.scopes.includes('admin')) s.registerTool('admin_only', { description: 'x' }, async () => ({ content: [] }));
    return s;
  }, { responseMode: 'json' });
  let role = 'admin';
  const f = (r: () => string) => (async (u: any, i: any) => { if (String(i.body).includes('"tools/list"')) lists++; return h.fetch(new Request(u, i), { authInfo: { token: r(), clientId: 'c', scopes: [r()] } }); }) as any;
  const mk = async (r: () => string, o: any = {}) => { const c = new Client({ name: 'c', version: '1' }, { versionNegotiation: { mode: 'auto' }, ...o }); await c.connect(new StreamableHTTPClientTransport(new URL('http://x/mcp'), { fetch: f(r) })); return c; };
  const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name).join('+');
  const one = await mk(() => role); const a = await names(one); role = 'user'; const b = await names(one);
  const store = new InMemoryResponseCacheStore();
  const A = await mk(() => 'admin', { responseCacheStore: store }), U = await mk(() => 'user', { responseCacheStore: store });
  const s1 = await names(A), s2 = await names(U);
  const store2 = new InMemoryResponseCacheStore();
  const A2 = await mk(() => 'admin', { responseCacheStore: store2, cachePartition: 'admin' }), U2 = await mk(() => 'user', { responseCacheStore: store2, cachePartition: 'user' });
  const p1 = await names(A2), p2 = await names(U2);
  console.log(JSON.stringify(hint ?? 'SDK default'), `| one client, token admin->user: ${a} -> ${b} | shared store, no partition: ${s1} / user sees ${s2} | shared store, partitions: ${p1} / user sees ${p2} | lists on wire ${lists}`);
}
process.exit(0);
```

## Output of cache.ts

<!-- prettier-ignore -->
```text
"SDK default" | one client, token admin->user: open+admin_only -> open | shared store, no partition: open+admin_only / user sees open | shared store, partitions: open+admin_only / user sees open | lists on wire 6
{"ttlMs":60000,"cacheScope":"private"} | one client, token admin->user: open+admin_only -> open+admin_only | shared store, no partition: open+admin_only / user sees open+admin_only | shared store, partitions: open+admin_only / user sees open | lists on wire 4
{"ttlMs":60000,"cacheScope":"public"} | one client, token admin->user: open+admin_only -> open+admin_only | shared store, no partition: open+admin_only / user sees open+admin_only | shared store, partitions: open+admin_only / user sees open+admin_only | lists on wire 3
```

## Output of span.ts

<!-- prettier-ignore -->
```text
tools/call throws {"code":2} {"mcp.method.name":"tools/call","jsonrpc.request.id":"1","mcp.protocol.version":"2025-11-25","gen_ai.operation.name":"execute_tool","gen_ai.tool.name":"throws","error.type":"tool_error"} events []
tools/call returns-error {"code":2} {"mcp.method.name":"tools/call","jsonrpc.request.id":"2","mcp.protocol.version":"2025-11-25","gen_ai.operation.name":"execute_tool","gen_ai.tool.name":"returns-error","error.type":"tool_error"} events []
prompts/get p-throws {"code":2,"message":"secret db name P"} {"mcp.method.name":"prompts/get","jsonrpc.request.id":"3","mcp.protocol.version":"2025-11-25","gen_ai.prompt.name":"p-throws","rpc.response.status_code":"-32603","error.type":"-32603"} events [["exception","secret db name P"]]
resources/read {"code":0} {"mcp.method.name":"resources/read","jsonrpc.request.id":"4","mcp.protocol.version":"2025-11-25","mcp.resource.uri":"test://r"} events []
tools/call noop {"code":2} {"mcp.method.name":"tools/call","jsonrpc.request.id":"5","mcp.protocol.version":"2025-11-25","gen_ai.operation.name":"execute_tool","gen_ai.tool.name":"noop","error.type":"tool_error"} events []
```
