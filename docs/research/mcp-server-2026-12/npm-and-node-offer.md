# Does Node or an npm package already do the job of the MCP server framework of the origin, an MCP server in a private repo?

Verdict: Node has nothing. On npm, no package does the whole job, but the origin already runs on the one that does most of it: the official SDK v2 (`@modelcontextprotocol/server`) covers serving, per-request servers, tracing and most of auth. What remains is a thin layer (definitions as values, typed request dependencies, one audience rule), which popular servers write by hand. Two frameworks do have the audience rule for all three kinds, but each takes over the app: xmcp (own compiler and file routing) and Effect (own runtime).
Inferred: "the framework" means the origin's define helpers plus the generic parts of its server, auth and SDK log modules; the SQL and domain code is the host's.

Correction to the brief: the origin uses neither `@modelcontextprotocol/sdk` nor `@hono/mcp`. It uses `@modelcontextprotocol/server` 2.5.0 (latest 2.6.0), `@modelcontextprotocol/ext-apps` 2.2.0, hono 5.0.3 and zod 4.6.7.

Package paths below, such as `tmcp/package.json`, are inside the published npm tarballs, at the versions under Candidates.

## Requirements (from the origin)

| #   | Check                                                                                                                                                                              | Origin                                       |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| R1  | A tool, resource and prompt are declared as values in their own files, apart from any server                                                                                       | the origin's `defineTool`                    |
| R2  | Handler input is typed from the schema; output schema, title and annotations are declared beside it                                                                                | the config type of the origin's `defineTool` |
| R3  | A new server per request; typed request dependencies reach the handler, the tool description and the prompt builder                                                                | the origin's server module                   |
| R4  | One audience rule for all three kinds: a person below it neither sees nor can use the item, and the handler's user type narrows                                                    | the origin's audience rule                   |
| R5  | Every tool call, prompt get and resource read gives one event (kind, name, ms, outcome) to an in-process listener, never input or text; a returned tool error differs from a throw | the origin's trace listener                  |
| R6  | Stateless Streamable HTTP as `fetch(Request)` on Hono 5, for 2026-07-28 and 2025-11-25 clients                                                                                     | the origin's server module                   |
| R7  | OAuth: resource metadata, 401 challenge, no error code when no token came, 503 with Retry-After when the key set is down, a reason for each refusal                                | the origin's auth module                     |
| R8  | MCP Apps: a `ui://` resource and a tool linked to it                                                                                                                               | the origin's `defineTool`                    |
| R9  | An error the SDK caught reaches the host with its own request                                                                                                                      | the origin's server module                   |
| R10 | SDK diagnostics go to a listener, not the console                                                                                                                                  | the origin's SDK log module                  |

## Findings

| Finding                                                                                                                                                                                                  | Evidence                                                                                                                                           | Proof  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Node 26.15.0 exports nothing named mcp, jsonrpc or rpc                                                                                                                                                   | the brief's builtinModules search printed no match, exit 0                                                                                         | probed |
| SDK 2.6.0 meets R2, R6, R8 and R10                                                                                                                                                                       | probe 1: both protocol versions on Hono 5.0.5; `logger` option at `@modelcontextprotocol/server/dist/extension-CgxFc4Af.d.mts:449` (R10 read only) | probed |
| SDK gives a server per request (R3 half) and R4 by not registering: a person without the role gets "Tool admin_only not found"                                                                           | probe 1; the rule itself is an `if` the host writes                                                                                                | probed |
| SDK has built-in tracing: `openTelemetry: true` writes one span per request with tool, prompt or resource name and `error.type: tool_error`, no input or text                                            | probe 1; `@modelcontextprotocol/server/dist/index-Bw6eohQt.d.mts:1805`; also in the installed 2.5.0, unused by the origin                          | probed |
| SDK has request middleware, `server.server.use('tools/call', …)`, marked experimental; it gave the R5 event for all three kinds. Also in 2.5.0                                                           | probe 1 on 2.6.0 and 2.5.0; `@modelcontextprotocol/server/dist/index-Bw6eohQt.d.mts:2393`                                                          | probed |
| At SDK level a throw and a returned tool error look the same (both `tool_error`); the origin's wrapper inside the handler tells them apart                                                               | probe 1, tools `boom` and `soft`                                                                                                                   | probed |
| SDK `requireBearerAuth` sends `error="invalid_token"` even when no token came, and answers 500 when the verifier throws a plain error (origin: no code, 503)                                             | probe 1, HTTP none and jwks                                                                                                                        | probed |
| SDK `onerror` gets the error but no request; an AsyncLocalStorage around `fetch` links them (R9)                                                                                                         | probe 1, x-break; `@modelcontextprotocol/server/dist/createMcpHandler-CUuLaePG.d.mts:285`                                                          | probed |
| `@hono/mcp` cannot help: it needs SDK v1, whose latest protocol is 2025-11-25                                                                                                                            | `@hono/mcp/package.json:39`; `@modelcontextprotocol/sdk/dist/esm/types.js:46`                                                                      | read   |
| `@modelcontextprotocol/hono` declares hono ^4.11.4, so not the origin's hono 5; the SDK's `fetch` needs no adapter                                                                                       | `@modelcontextprotocol/hono/package.json:43`                                                                                                       | read   |
| tmcp's `enabled` only hides from lists: a user without the role called the hidden tool and got "ADMIN DATA", and the hidden prompt and resource too                                                      | probe 2; list filter at `tmcp/src/index.js:599`, no check in the call at `tmcp/src/index.js:655`                                                   | probed |
| fastmcp's `canAccess` hides and refuses, for tools only; prompt and resource stayed open. It negotiated 2025-11-25 even with an auto client                                                              | probe 3; `fastmcp/dist/FastMCP-e3ea880e.d.ts:814`                                                                                                  | probed |
| xmcp's `authorize` hides and refuses tools, prompts and resources, on Hono 5, both protocol versions                                                                                                     | probe 4; `xmcp/dist/types/mcp-middleware.d.ts:105`                                                                                                 | probed |
| Effect's `McpServer.visibility` and `middleware` cover R4 and typed request services for every kind, inside the Effect runtime                                                                           | `effect/dist/ai/McpServer.d.ts:368`                                                                                                                | read   |
| Popular servers hand-write this layer: 10 repos in the first result pages have their own MCP define helper (umami, langfuse, superset, payload, sentry-mcp, playwright, UI-TARS, BrowserOS, tsed, ruflo) | see Leaders                                                                                                                                        | read   |
| The origin's layer is 382 lines without its test, 146 of them defineTool and 131 the trace listener, which also sums the host's own step times                                                           | `wc -l` on the origin's define helpers                                                                                                             | probed |

## Candidates

Install = packages added by `npm install --dry-run`. Downloads = last week. Dates are the latest stable release.

| Package                        | Version, date                   | Downloads             | Install                       | R1 values                              | R3 request deps                                       | R4 audience, 3 kinds                                     | R5 trace                                                        | R6 both eras, fetch                                    | R7 auth                     | Why it is not the answer alone                                               |
| ------------------------------ | ------------------------------- | --------------------- | ----------------------------- | -------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------ | --------------------------- | ---------------------------------------------------------------------------- |
| @modelcontextprotocol/server   | 2.6.0, 2026-12-17               | 44.3M                 | 4                             | misses                                 | partly: factory closure                               | partly: host's `if`                                      | meets by OTel; listener by `use`                                | meets                                                  | partly                      | It is the base, not the layer                                                |
| @modelcontextprotocol/sdk (v1) | 1.32.3, 2026-12-17              | 103.1M                | 95                            | misses                                 | partly                                                | partly                                                   | misses                                                          | misses 2026-07-28                                      | partly                      | Older line                                                                   |
| @hono/mcp                      | 0.4.2, 2026-12-24               | 603k                  | 98                            | misses                                 | misses                                                | misses                                                   | misses                                                          | misses 2026-07-28                                      | partly: SDK v1 OAuth routes | Transport and auth for SDK v1 only                                           |
| mcp-handler (vercel-labs)      | 2.6.0, 2026-12-16               | 2.0M                  | 7                             | misses                                 | misses: initializer gets only the server              | misses                                                   | meets: OTel, `onEvent`                                          | meets                                                  | partly: `withMcpAuth`       | A wrapper on the SDK handler that drops the request context R3 needs         |
| tmcp                           | 1.20.1, 2026-10-26              | 5.6M                  | 7                             | meets                                  | partly: `server.ctx.custom`                           | fails: list only                                         | misses                                                          | meets, but negotiated 2025-06-18 with the older client | own OAuth package           | Hidden items stay callable; own protocol code, not the SDK                   |
| fastmcp                        | 4.30.42, 2026-12-23             | 667k                  | 156                           | partly: plain objects for `addTool`    | partly: session                                       | partly: tools only                                       | partly: `onToolCall` has name and arguments, no time or outcome | misses 2026-07-28                                      | meets                       | SDK v1; prompts and resources ungated                                        |
| xmcp                           | 1.17.0, 2026-12-17              | 62k                   | 2, plus @xmcp-dev/compiler    | partly: one file each, found by folder | partly: authInfo and a key-value store, no typed deps | meets                                                    | meets: `mcp` middleware                                         | meets                                                  | partly: host verifies       | Needs `xmcp build` and file routing; sends usage telemetry by default        |
| effect (`effect/ai`)           | 4.2.2, 2026-12-23               | 55.8M (all of effect) | 1                             | meets                                  | meets                                                 | meets                                                    | meets: spans                                                    | read only                                              | host's middleware           | Every handler becomes an Effect; the module is marked unstable               |
| @effect/ai                     | 0.37.0, 2026-10-22              | 87k                   | not run                       | –                                      | –                                                     | –                                                        | –                                                               | –                                                      | –                           | The Effect 3 line; the server now lives in `effect/ai`                       |
| mcp-use                        | 2.14.0, 2026-12-18              | 47k                   | dry run refused: EALLOWREMOTE | misses: `server.tool(def, cb)`         | partly: Hono context                                  | partly: by hand in list and call middleware              | meets: `mcp:*` middleware                                       | meets by its SDK 2.5.0 dependency                      | meets: provider kits        | Brings its CLI and inspector; owns the Hono app (hono ^4)                    |
| @mastra/mcp                    | 2.13.2, 2026-12-18              | 1.4M                  | 150                           | partly: Mastra tools                   | partly: request context                               | partly: FGA check on tools                               | meets inside Mastra                                             | meets, legacy off by default                           | partly                      | Needs @mastra/core                                                           |
| @rekog/mcp-nest                | 2.4.0, 2026-12-22               | 319k                  | 31                            | decorators                             | Nest injection                                        | partly: scopes and roles on tools                        | Nest interceptors (unproven)                                    | needs Nest                                             | guards                      | NestJS only                                                                  |
| agents (Cloudflare)            | 0.38.1, 2026-12-22              | 3.5M                  | 85                            | misses                                 | SDK factory                                           | misses                                                   | misses                                                          | meets                                                  | misses                      | `createMcpHandler` is the SDK factory with a Worker signature                |
| @cyanheads/mcp-ts-core         | 0.13.27, 2026-12-13             | 26k                   | not run                       | meets: `tool(name, def)`               | partly                                                | partly: scope check before the handler; hiding not found | meets: OTel                                                     | `createApp` owns the server                            | meets                       | Takes over process, logging and storage                                      |
| @airmcp-dev/core               | 0.5.2, 2026-09-25               | not checked           | 2                             | meets                                  | misses                                                | misses                                                   | middleware                                                      | not probed                                             | not found                   | String parameter types instead of zod; no per-request user in the define API |
| mcp-framework                  | 0.2.22, 2026-04-16              | 62k                   | 155                           | classes (`MCPTool`)                    | misses                                                | misses                                                   | misses                                                          | SDK v1, zod 3                                          | partly                      | Old base                                                                     |
| muppet                         | 0.3.2, 2025-07-21               | 74                    | 5                             | –                                      | –                                                     | –                                                        | –                                                               | –                                                      | –                           | No release for 17 months                                                     |
| @lynq/lynq                     | 0.13.0, 2026-03-20              | 181                   | 96                            | –                                      | –                                                     | tool visibility by middleware (read in its description)  | –                                                               | SDK v1                                                 | –                           | Unused, zod 3, no release since March                                        |
| @ai-sdk/mcp                    | 2.0.122, 2026-12-23             | 12.0M                 | 15                            | client only                            | –                                                     | –                                                        | –                                                               | –                                                      | –                           | No server export found                                                       |
| eve `mcpChannel` (Vercel)      | 1.16.0 installed, 1.27.0 latest | –                     | –                             | agent tools                            | –                                                     | misses                                                   | –                                                               | meets                                                  | eve auth                    | Publishes an eve agent, not a free-standing server                           |

How each one declares a tool:

- SDK v2, tested: `server.registerTool('echo', { title, description, inputSchema: z.object({…}), outputSchema, annotations }, async ({ text }, ctx) => …)`, and `registerPrompt`, `registerResource`.
- tmcp, tested: `defineTool({ name, description, schema, outputSchema, enabled }, async ({ text }) => …)`, then `server.tools([echo])`; also `definePrompt`, `defineResource`.
- fastmcp, tested: `server.addTool({ name, description, parameters, canAccess, execute })`.
- xmcp, tested: a file with `export const schema`, `export const metadata` and a default function.
- Effect, from its docs: `Tool.make("WhoAmI", { success: Schema.String, dependencies: [CurrentUser] })`, then `Toolkit.make(WhoAmI)` and `McpServer.toolkit(Tools)`.
- airmcp, from its docs: `defineTool('search', { description, params: { query: 'string' }, handler })`.

## Gaps left if the plan is "SDK v2 alone"

Each needs the owner's ruling: keep in a thin layer, leave to the host, or drop.

1. No definition value: `registerTool` needs a live server (R1). A plain function `(server, deps) => server.registerTool(…)` in its own file covers it with no library; probe 1 does this for `echo`.
2. No typed request dependencies in the handler (R3). The same function closes over them.
3. No audience rule or narrowed user type (R4). This is the gap with real content: tmcp shows how it goes wrong.
4. No stable in-process call event (R5): OpenTelemetry spans are stable API, `use` is experimental, and neither tells a throw from a returned tool error.
5. No-token challenge carries an error code, and a key outage is 500, not 503 (R7).
6. `onerror` has no request (R9).

## Leaders

| Tool                                                                                                                                                                                                                  | Choice                                                                                                                                   | Source                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| umami                                                                                                                                                                                                                 | own `defineTool`, a list, `registerTool(server, def, context)`, same READ_ONLY constant and result helpers as the origin, timing by hand | [tool.ts](https://raw.githubusercontent.com/umami-software/umami/master/packages/mcp/src/lib/tool.ts) line 23                          |
| langfuse                                                                                                                                                                                                              | own `defineTool` with `action` checked for discovery and calls, `isAvailable`                                                            | [define-tool.ts](https://raw.githubusercontent.com/langfuse/langfuse/main/web/src/features/mcp/core/define-tool.ts) line 167           |
| superset                                                                                                                                                                                                              | own `defineTool(server, def)` with an authenticated context and a call event (time, success)                                             | [define-tool.ts](https://raw.githubusercontent.com/superset-sh/superset/main/packages/mcp/src/define-tool.ts) line 129                 |
| payload                                                                                                                                                                                                               | own `defineTool({…}).handler(fn)` and `definePrompt`                                                                                     | [defineTool.ts](https://raw.githubusercontent.com/payloadcms/payload/main/packages/plugin-mcp/src/defineTool.ts) line 16               |
| sentry-mcp                                                                                                                                                                                                            | own `defineTool`                                                                                                                         | [define.ts](https://raw.githubusercontent.com/getsentry/sentry-mcp/main/packages/mcp-core/src/internal/tool-helpers/define.ts) line 32 |
| playwright                                                                                                                                                                                                            | own `defineToolSchema`                                                                                                                   | [tool.ts](https://raw.githubusercontent.com/microsoft/playwright/main/packages/playwright-core/src/tools/utils/mcp/tool.ts) line 44    |
| Majority: a hand-written define helper over the SDK; outliers: kubb uses tmcp's `defineTool`. This is the first page of a search for `defineTool`, so it finds hand-writers by design; it is no share of all servers. |

### Go and .NET names

| SDK                      | Primitive names                                                                       | How a tool is declared                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Per-request server, gate, middleware                                                                                                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Official Go v1.9.1       | `Tool`, `Prompt`, `Resource`                                                          | typed handler: `mcp.AddTool(server, &mcp.Tool{Name, Description}, handler)`, [line 628](https://raw.githubusercontent.com/modelcontextprotocol/go-sdk/v1.9.1/mcp/server.go)                                                                                                                                                                                                                                                                                                                | `NewStreamableHTTPHandler(getServer func(*http.Request) *Server)`, [line 288](https://raw.githubusercontent.com/modelcontextprotocol/go-sdk/v1.9.1/mcp/streamable.go); `AddReceivingMiddleware`                            |
| mark3labs/mcp-go v1.10.0 | `ServerTool`, `ServerPrompt`, `ServerResource` (definition plus handler as one value) | builder: `mcp.NewTool("name", mcp.WithString(…))` and `s.AddTool(tool, handler)`, [lines 110 and 1121](https://raw.githubusercontent.com/mark3labs/mcp-go/v1.10.0/server/server.go)                                                                                                                                                                                                                                                                                                        | `WithToolFilter`, `WithToolHandlerMiddleware`                                                                                                                                                                              |
| Official C# v2.5.0       | `McpServerTool`, `McpServerPrompt`, `McpServerResource` (values)                      | attribute [`McpServerTool`](https://raw.githubusercontent.com/modelcontextprotocol/csharp-sdk/v2.5.0/src/ModelContextProtocol.Core/Server/McpServerToolAttribute.cs), or [`McpServerTool.Create`](https://raw.githubusercontent.com/modelcontextprotocol/csharp-sdk/v2.5.0/src/ModelContextProtocol.Core/Server/McpServerTool.cs), added by [`WithTools`](https://raw.githubusercontent.com/modelcontextprotocol/csharp-sdk/v2.5.0/src/ModelContextProtocol/McpServerBuilderExtensions.cs) | [`AddAuthorizationFilters`](https://raw.githubusercontent.com/modelcontextprotocol/csharp-sdk/v2.5.0/src/ModelContextProtocol.AspNetCore/HttpMcpServerBuilderExtensions.cs): `[Authorize]` on tools, prompts and resources |

## Conflicts

- `requireBearerAuth` under `@hono/node-server`: a comment in the origin's auth module says `instanceof Response` misses the SDK's refusal, so a refused request passes; probe 1 on the origin's exact versions (server 2.5.0, node-server 2.1.13, hono 5.0.3) caught every refusal. Trusted: the probe for this setup only; the origin's host may load modules in another order. Retest there before dropping the workaround.
- tmcp `enabled`: its README speaks of showing or hiding by user permission; the code and probe show no refusal on use. Trusted: the probe.

## Not a fit and dead ends

- mcp-server-framework, @mcpview/server, mcponce, nexai-mcp-server, nitrostack, @frontmcp/sdk, @vitemcp/server, @tsed/platform-mcp, @outfitter/mcp, @useagents/redop, @reaatech/mcp-server-engine — found in search, not evaluated beyond version, dependencies or description; the ones whose downloads were seen have under 10k a week (2026-12-24).
- @posthog/mcp, @better-auth/mcp, @clerk/mcp-tools — analytics and auth add-ons, not a server layer.
- `@stdlib` — the keyword and scope searches returned lodash, maths and assert packages, no MCP.

## Terms

- Stateless Streamable HTTP: each POST is a complete exchange with no session, so any host can answer it, like a plain Hono route.
- Protocol era: 2026-07-28 clients send everything per request; 2025-11-25 clients open with `initialize`.
- OpenTelemetry span: one timed record of an operation, sent to whatever exporter the app registers.

## Searched

- Read fully: the origin's define helpers (not the test's end), server module, SDK log module and MCP route; most of its auth module.
- npm search terms: keywords:stdlib mcp; @stdlib mcp; mcp server framework; mcp server hono; model context protocol server typescript; mcp streamable http stateless; mcp server middleware; vercel mcp; mcp oauth protected resource.
- GitHub: repositories "mcp server framework language:TypeScript pushed:>2026-11-01" by stars; "org:vercel-labs mcp"; code search for `export function defineTool`, `from 'tmcp/tool'`, `createMcpHandler(`, `.registerTool = `.
- Backlog: no MCP server decision in agent-backlog.
- Searched and absent: a definition helper (`defineTool`, `createTool`) in the SDK 2.6.0 type files; `.server.use('tools/call'` in public TypeScript (0 results); a server factory or class in @ai-sdk/mcp's index.d.ts and README.
- Failed: `npm install --dry-run mcp-use` — EALLOWREMOTE, the local npm policy; fallback: read the tarball. One grep.app regex failed on a word-boundary pattern; fallback: literal queries.

## Open

- Does the origin's bearer workaround still matter in its own host? — next probe: call `requireBearerAuth` in the origin's test stack.
- Effect and mcp-use were read, not run. — next probe: `McpServer.layerHttpRequestScoped` with one visibility.
- Is `use` leaving experimental status? — next probe: read the typescript-sdk issues on extension SEPs.
- Side effects of probe 4: xmcp's first build says it sends anonymous usage data, so one report probably went out; I then turned it off, which wrote xmcp's `telemetry.json` in the user config folder.

## Probe 1: SDK v2 on Hono 5 (`probe.ts`)

<!-- prettier-ignore -->
```ts
import { AsyncLocalStorage } from 'node:async_hooks';
import { serve } from '@hono/node-server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { registerAppResource, registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import { McpServer, createMcpHandler, requireBearerAuth, OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { Hono } from 'hono';
import { z } from 'zod';

const exporter = new InMemorySpanExporter();
new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  .register({ contextManager: new AsyncLocalStorageContextManager() });

// R1 with no wrapper: a "definition" is a plain function that takes the server.
const echo = (s: McpServer, d: { greeting: string }) =>
  s.registerTool('echo', { title: 'Echo', description: `says ${d.greeting}`, inputSchema: z.object({ text: z.string() }),
    outputSchema: z.object({ out: z.string() }), annotations: { readOnlyHint: true } },
    async ({ text }) => ({ content: [], structuredContent: { out: `${d.greeting} ${text}` } }));

const failed = new AsyncLocalStorage<(e: Error) => void>();
const log: unknown[] = [];
const handler = createMcpHandler(({ authInfo, requestInfo }) => {
  if (requestInfo?.headers.get('x-break')) throw new Error('factory broke');
  const server = new McpServer({ name: 'p', version: '1' }, { openTelemetry: true, capabilities: { tools: {}, prompts: {}, resources: {} } });
  const admin = authInfo?.extra?.role === 'admin';
  echo(server, { greeting: admin ? 'hello admin' : 'hello' });
  server.registerTool('boom', { description: 'x' }, async () => { throw new Error('secret text'); });
  server.registerTool('soft', { description: 'x' }, async () => ({ isError: true, content: [] }));
  if (admin) server.registerTool('admin_only', { description: 'x' }, async () => ({ content: [] }));
  server.registerPrompt('p1', { description: 'x' }, () => ({ messages: [] }));
  server.registerResource('r1', 'test://r1', { description: 'x' }, async () => ({ contents: [{ uri: 'test://r1', text: 'hi' }] }));
  registerAppTool(server, 'card', { description: 'x', _meta: { ui: { resourceUri: 'ui://a/b.html' } } }, async () => ({ content: [] }));
  registerAppResource(server, 'card', 'ui://a/b.html', { description: 'x' }, async () => ({ contents: [{ uri: 'ui://a/b.html', mimeType: 'text/html;profile=mcp-app', text: '<p>' }] }));
  for (const m of ['tools/call', 'prompts/get', 'resources/read'] as const)
    server.server.use(m, async (req, ctx, next) => {
      const t = performance.now(); let outcome = 'error';
      try { const r = await next(req, ctx); outcome = (r as { isError?: boolean }).isError ? 'tool-error' : 'ok'; return r; }
      finally { log.push({ method: m, name: (req.params as any).name ?? (req.params as any).uri, outcome, ms: performance.now() - t < 1000 }); }
    });
  return server;
}, { legacy: 'stateless', responseMode: 'json', onerror: (e) => failed.getStore()?.(e) });

const gate = requireBearerAuth({ requiredScopes: ['mcp'], resourceMetadataUrl: 'http://localhost/.well-known/oauth-protected-resource/mcp',
  verifier: { async verifyAccessToken(token: string) {
    if (token === 'bad') throw new OAuthError(OAuthErrorCode.InvalidToken, 'bad token');
    if (token === 'jwks') throw new Error('jwks down');
    return { token, clientId: 'c', scopes: ['mcp'], expiresAt: Date.now() / 1000 + 60, extra: { role: token } };
  } } });
const app = new Hono();
app.all('/mcp', async (c) => {
  const auth = await gate(c.req.raw);
  if (auth instanceof Response) return auth;
  if (!('token' in auth)) { console.log('  !! instanceof Response MISSED the refusal; value is', auth.constructor.name, (auth as any).status); return auth as any; }
  return failed.run((e) => console.log('  host saw error:', e.message), () => handler.fetch(c.req.raw, { authInfo: auth }));
});
const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
await new Promise((r) => server.once('listening', r));
const url = new URL(`http://127.0.0.1:${(server.address() as any).port}/mcp`);
setTimeout(() => process.exit(9), 30_000).unref();

for (const mode of [undefined, 'auto'] as const) for (const role of ['user', 'admin']) {
  const client = new Client({ name: 't', version: '1' }, mode ? { versionNegotiation: { mode } } : {});
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${role}` } } }));
  console.log(`\n[${role}] protocol`, client.getNegotiatedProtocolVersion?.());
  console.log(' tools', (await client.listTools()).tools.map((t) => t.name + (t._meta ? ' ' + JSON.stringify(t._meta) : '')).join(', '));
  console.log(' echo', JSON.stringify((await client.callTool({ name: 'echo', arguments: { text: 'x' } })).structuredContent));
  console.log(' boom', JSON.stringify(await client.callTool({ name: 'boom' }).catch((e) => String(e))));
  await client.callTool({ name: 'soft' });
  console.log(' admin_only', JSON.stringify(await client.callTool({ name: 'admin_only' }).catch((e) => 'THROWN ' + e.message)));
  await client.getPrompt({ name: 'p1' }); await client.readResource({ uri: 'test://r1' });
  await client.close();
}
console.log('\nmiddleware log of last client'); for (const l of log.slice(-6)) console.log(' ', JSON.stringify(l));
console.log('\nOTel spans (server)'); for (const s of exporter.getFinishedSpans().slice(-10)) console.log(' ', s.name, JSON.stringify(s.attributes), JSON.stringify(s.status));
for (const [n, h] of Object.entries({ none: {}, bad: { authorization: 'Bearer bad' }, jwks: { authorization: 'Bearer jwks' }, 'x-break': { authorization: 'Bearer user', 'x-break': '1' } })) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...h } as any, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  console.log(`\nHTTP ${n}:`, r.status, r.headers.get('www-authenticate'), (await r.text()).slice(0, 200));
}
await handler.close(); server.close(); process.exit(0);
```

<!-- prettier-ignore -->
```text
responseMode: 'json' drops mid-call notifications. subscriptions/listen and events/stream are always streamed regardless; other notifications emitted before a result are dropped.

[user] protocol 2025-11-25
 tools echo, boom, soft, card {"ui":{"resourceUri":"ui://a/b.html"},"ui/resourceUri":"ui://a/b.html"}
 echo {"out":"hello x"}
 boom {"content":[{"type":"text","text":"secret text"}],"isError":true}
 admin_only "THROWN Tool admin_only not found"

[admin] protocol 2025-11-25
 tools echo, boom, soft, admin_only, card {"ui":{"resourceUri":"ui://a/b.html"},"ui/resourceUri":"ui://a/b.html"}
 echo {"out":"hello admin x"}
 boom {"content":[{"type":"text","text":"secret text"}],"isError":true}
 admin_only {"content":[]}

[user] protocol 2026-07-28
 tools echo, boom, soft, card {"ui":{"resourceUri":"ui://a/b.html"},"ui/resourceUri":"ui://a/b.html"}
 echo {"out":"hello x"}
 boom {"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"p","version":"1"}},"content":[{"type":"text","text":"secret text"}],"isError":true}
 admin_only "THROWN Tool admin_only not found"

[admin] protocol 2026-07-28
 tools echo, boom, soft, admin_only, card {"ui":{"resourceUri":"ui://a/b.html"},"ui/resourceUri":"ui://a/b.html"}
 echo {"out":"hello admin x"}
 boom {"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"p","version":"1"}},"content":[{"type":"text","text":"secret text"}],"isError":true}
 admin_only {"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"p","version":"1"}},"content":[]}

middleware log of last client
  {"method":"tools/call","name":"echo","outcome":"ok","ms":true}
  {"method":"tools/call","name":"boom","outcome":"tool-error","ms":true}
  {"method":"tools/call","name":"soft","outcome":"tool-error","ms":true}
  {"method":"tools/call","name":"admin_only","outcome":"ok","ms":true}
  {"method":"prompts/get","name":"p1","outcome":"ok","ms":true}
  {"method":"resources/read","name":"test://r1","outcome":"ok","ms":true}

OTel spans (server)
  prompts/get p1 {"mcp.method.name":"prompts/get","jsonrpc.request.id":"5","mcp.protocol.version":"2026-07-28","gen_ai.prompt.name":"p1","network.protocol.name":"http","network.transport":"tcp"} {"code":0}
  resources/read {"mcp.method.name":"resources/read","jsonrpc.request.id":"6","mcp.protocol.version":"2026-07-28","mcp.resource.uri":"test://r1","network.protocol.name":"http","network.transport":"tcp"} {"code":0}
  server/discover {"mcp.method.name":"server/discover","jsonrpc.request.id":"server-discover-probe-1","mcp.protocol.version":"2026-07-28","network.protocol.name":"http","network.transport":"tcp"} {"code":0}
  tools/list {"mcp.method.name":"tools/list","jsonrpc.request.id":"0","mcp.protocol.version":"2026-07-28","network.protocol.name":"http","network.transport":"tcp"} {"code":0}
  tools/call echo {"mcp.method.name":"tools/call","jsonrpc.request.id":"1","mcp.protocol.version":"2026-07-28","gen_ai.operation.name":"execute_tool","gen_ai.tool.name":"echo","network.protocol.name":"http","network.transport":"tcp"} {"code":0}
  tools/call boom {"mcp.method.name":"tools/call","jsonrpc.request.id":"2","mcp.protocol.version":"2026-07-28","gen_ai.operation.name":"execute_tool","gen_ai.tool.name":"boom","network.protocol.name":"http","network.transport":"tcp","error.type":"tool_error"} {"code":2}
  tools/call soft {"mcp.method.name":"tools/call","jsonrpc.request.id":"3","mcp.protocol.version":"2026-07-28","gen_ai.operation.name":"execute_tool","gen_ai.tool.name":"soft","network.protocol.name":"http","network.transport":"tcp","error.type":"tool_error"} {"code":2}
  tools/call admin_only {"mcp.method.name":"tools/call","jsonrpc.request.id":"4","mcp.protocol.version":"2026-07-28","gen_ai.operation.name":"execute_tool","gen_ai.tool.name":"admin_only","network.protocol.name":"http","network.transport":"tcp"} {"code":0}
  prompts/get p1 {"mcp.method.name":"prompts/get","jsonrpc.request.id":"5","mcp.protocol.version":"2026-07-28","gen_ai.prompt.name":"p1","network.protocol.name":"http","network.transport":"tcp"} {"code":0}
  resources/read {"mcp.method.name":"resources/read","jsonrpc.request.id":"6","mcp.protocol.version":"2026-07-28","mcp.resource.uri":"test://r1","network.protocol.name":"http","network.transport":"tcp"} {"code":0}

HTTP none: 401 Bearer error="invalid_token", error_description="Missing Authorization header", scope="mcp", resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp" {"error":"invalid_token","error_description":"Missing Authorization header"}

HTTP bad: 401 Bearer error="invalid_token", error_description="bad token", scope="mcp", resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp" {"error":"invalid_token","error_description":"bad token"}

HTTP jwks: 500 null {"error":"server_error","error_description":"Internal Server Error"}
  host saw error: factory broke

HTTP x-break: 500 null {"jsonrpc":"2.0","error":{"code":-32603,"message":"Internal server error"},"id":1}
```

## Probe: tmcp (`probe.ts`)

<!-- prettier-ignore -->
```ts
import { ZodJsonSchemaAdapter } from '@tmcp/adapter-zod';
import { HttpTransport } from '@tmcp/transport-http';
import { McpServer } from 'tmcp';
import { defineTool } from 'tmcp/tool';
import { definePrompt } from 'tmcp/prompt';
import { defineResource } from 'tmcp/resource';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
const server = new McpServer({ name: 'p', version: '1', description: 'x' }, { adapter: new ZodJsonSchemaAdapter(), capabilities: { tools: {}, prompts: {}, resources: {} } }).withContext<{ role: string }>();
const isAdmin = () => server.ctx.custom?.role === 'admin';
const echo = defineTool({ name: 'echo', title: 'Echo', description: 'Echo', schema: z.object({ text: z.string() }), outputSchema: z.object({ out: z.string() }), annotations: { readOnlyHint: true } },
  async ({ text }) => ({ content: [{ type: 'text', text }], structuredContent: { out: `${server.ctx.custom?.role} ${text}` } }));
const admin = defineTool({ name: 'admin_only', description: 'x', enabled: isAdmin }, async () => ({ content: [{ type: 'text', text: 'ADMIN DATA' }] }));
const boom = defineTool({ name: 'boom', description: 'x' }, async () => { throw new Error('secret text'); });
const p1 = definePrompt({ name: 'p1', description: 'x', enabled: isAdmin }, async () => ({ messages: [{ role: 'user', content: { type: 'text', text: 'ADMIN PROMPT' } }] }));
const r1 = defineResource({ name: 'r1', description: 'x', uri: 'test://r1', enabled: isAdmin }, async (uri) => ({ contents: [{ uri, text: 'ADMIN RES' }] }));
server.tools([echo, admin, boom]); server.prompts([p1]); server.resources([r1]);
const http = new HttpTransport(server, { path: '/mcp' });
const f = (role: string) => async (u: any, init?: any) => (await http.respond(new Request(u, init), { role })) ?? new Response(null, { status: 404 });
for (const mode of [undefined, 'auto'] as const) for (const role of ['user', 'admin']) {
  const client = new Client({ name: 't', version: '1' }, mode ? { versionNegotiation: { mode } } : {});
  await client.connect(new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), { fetch: f(role) as any }));
  console.log(`[${role}] protocol`, client.getNegotiatedProtocolVersion?.());
  const t = async (n: string, p: Promise<unknown>) => console.log(' ', n, JSON.stringify(await p.catch((e) => 'THROWN ' + e.message)).slice(0, 220));
  await t('tools', client.listTools().then((r) => r.tools.map((x) => x.name)));
  await t('echo', client.callTool({ name: 'echo', arguments: { text: 'x' } }));
  await t('admin_only call', client.callTool({ name: 'admin_only' }));
  await t('prompt get', client.getPrompt({ name: 'p1' }));
  await t('resource read', client.readResource({ uri: 'test://r1' }));
  await t('boom', client.callTool({ name: 'boom' }));
  await client.close();
}
process.exit(0);
```

<!-- prettier-ignore -->
```text
[user] protocol 2025-06-18
  tools ["echo","boom"]
  echo {"content":[{"type":"text","text":"x"}],"structuredContent":{"out":"user x"}}
  admin_only call {"content":[{"type":"text","text":"ADMIN DATA"}]}
  prompt get {"messages":[{"role":"user","content":{"type":"text","text":"ADMIN PROMPT"}}]}
  resource read {"contents":[{"uri":"test://r1","text":"ADMIN RES"}]}
An unexpected error occurred while executing "tools/call" JSON-RPC method: Error: secret text
  boom "THROWN secret text"
[admin] protocol 2025-06-18
  tools ["echo","admin_only","boom"]
  echo {"content":[{"type":"text","text":"x"}],"structuredContent":{"out":"admin x"}}
  admin_only call {"content":[{"type":"text","text":"ADMIN DATA"}]}
  prompt get {"messages":[{"role":"user","content":{"type":"text","text":"ADMIN PROMPT"}}]}
  resource read {"contents":[{"uri":"test://r1","text":"ADMIN RES"}]}
An unexpected error occurred while executing "tools/call" JSON-RPC method: Error: secret text
  boom "THROWN secret text"
[user] protocol 2026-07-28
  tools ["echo","boom"]
  echo {"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"p","version":"1","description":"x"}},"content":[{"type":"text","text":"x"}],"structuredContent":{"out":"user x"}}
  admin_only call {"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"p","version":"1","description":"x"}},"content":[{"type":"text","text":"ADMIN DATA"}]}
  prompt get {"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"p","version":"1","description":"x"}},"messages":[{"role":"user","content":{"type":"text","text":"ADMIN PROMPT"}}]}
  resource read {"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"p","version":"1","description":"x"}},"ttlMs":0,"cacheScope":"private","contents":[{"uri":"test://r1","text":"ADMIN RES"}]}
An unexpected error occurred while executing "tools/call" JSON-RPC method: Error: secret text
  boom "THROWN secret text"
[admin] protocol 2026-07-28
  tools ["echo","admin_only","boom"]
  echo {"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"p","version":"1","description":"x"}},"content":[{"type":"text","text":"x"}],"structuredContent":{"out":"admin x"}}
  admin_only call {"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"p","version":"1","description":"x"}},"content":[{"type":"text","text":"ADMIN DATA"}]}
  prompt get {"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"p","version":"1","description":"x"}},"messages":[{"role":"user","content":{"type":"text","text":"ADMIN PROMPT"}}]}
  resource read {"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"p","version":"1","description":"x"}},"ttlMs":0,"cacheScope":"private","contents":[{"uri":"test://r1","text":"ADMIN RES"}]}
An unexpected error occurred while executing "tools/call" JSON-RPC method: Error: secret text
  boom "THROWN secret text"
```

## Probe: fastmcp (`probe.ts`)

<!-- prettier-ignore -->
```ts
import { FastMCP } from 'fastmcp';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
const calls: unknown[] = [];
const quiet = { debug() {}, error() {}, info() {}, log() {}, warn() {} };
const server = new FastMCP<{ role: string }>({ name: 'p', version: '1.0.0', logger: quiet, authenticate: async (req: any) => ({ role: (req.headers.authorization ?? '').split(' ')[1] }) , onToolCall: (c: any) => { calls.push(c); } } as any);
server.addTool({ name: 'echo', description: 'Echo', parameters: z.object({ text: z.string() }), annotations: { readOnlyHint: true }, execute: async ({ text }, { session }) => `${session?.role} ${text}` });
server.addTool({ name: 'admin_only', description: 'x', canAccess: (a) => a.role === 'admin', execute: async () => 'ADMIN DATA' });
server.addPrompt({ name: 'p1', description: 'x', load: async () => 'PROMPT', canAccess: (a: any) => a.role === 'admin' } as any);
server.addResource({ name: 'r1', uri: 'test://r1', mimeType: 'text/plain', load: async () => ({ text: 'RES' }), canAccess: (a: any) => a.role === 'admin' } as any);
const port = 47391;
setTimeout(() => process.exit(9), 30_000).unref();
await server.start({ transportType: 'httpStream', httpStream: { port, stateless: true, host: '127.0.0.1' } as any });
for (const mode of [undefined, 'auto'] as const) for (const role of ['user', 'admin']) {
  const client = new Client({ name: 't', version: '1' }, mode ? { versionNegotiation: { mode } } : {});
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${role}` } } }));
  console.log(`[${role}] protocol`, client.getNegotiatedProtocolVersion?.());
  const t = async (n: string, p: Promise<unknown>) => console.log(' ', n, JSON.stringify(await p.catch((e) => 'THROWN ' + e.message)).slice(0, 200));
  await t('tools', client.listTools().then((r) => r.tools.map((x) => x.name)));
  await t('echo', client.callTool({ name: 'echo', arguments: { text: 'x' } }));
  await t('admin_only call', client.callTool({ name: 'admin_only' }));
  await t('prompt get', client.getPrompt({ name: 'p1' }));
  await t('resource read', client.readResource({ uri: 'test://r1' }));
  await client.close();
}
console.log('onToolCall', JSON.stringify(calls).slice(0, 400));
await server.stop(); process.exit(0);
```

<!-- prettier-ignore -->
```text
[user] protocol 2025-11-25
  tools ["echo"]
  echo {"content":[{"type":"text","text":"user x"}]}
  admin_only call "THROWN MCP error -32602: Unknown tool: admin_only"
  prompt get {"description":"x","messages":[{"role":"user","content":{"type":"text","text":"PROMPT"}}]}
  resource read {"contents":[{"uri":"test://r1","mimeType":"text/plain","text":"RES"}]}
[admin] protocol 2025-11-25
  tools ["echo","admin_only"]
  echo {"content":[{"type":"text","text":"admin x"}]}
  admin_only call {"content":[{"type":"text","text":"ADMIN DATA"}]}
  prompt get {"description":"x","messages":[{"role":"user","content":{"type":"text","text":"PROMPT"}}]}
  resource read {"contents":[{"uri":"test://r1","mimeType":"text/plain","text":"RES"}]}
[user] protocol 2025-11-25
  tools ["echo"]
  echo {"content":[{"type":"text","text":"user x"}]}
  admin_only call "THROWN MCP error -32602: Unknown tool: admin_only"
  prompt get {"description":"x","messages":[{"role":"user","content":{"type":"text","text":"PROMPT"}}]}
  resource read {"contents":[{"uri":"test://r1","mimeType":"text/plain","text":"RES"}]}
[admin] protocol 2025-11-25
  tools ["echo","admin_only"]
  echo {"content":[{"type":"text","text":"admin x"}]}
  admin_only call {"content":[{"type":"text","text":"ADMIN DATA"}]}
  prompt get {"description":"x","messages":[{"role":"user","content":{"type":"text","text":"PROMPT"}}]}
  resource read {"contents":[{"uri":"test://r1","mimeType":"text/plain","text":"RES"}]}
onToolCall [{"arguments":{"text":"x"},"toolName":"echo"},{"arguments":{"text":"x"},"toolName":"echo"},{"arguments":{},"toolName":"admin_only"},{"arguments":{"text":"x"},"toolName":"echo"},{"arguments":{"text":"x"},"toolName":"echo"},{"argum
```

## Probe: xmcp (`probe.ts`)

<!-- prettier-ignore -->
```ts
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Hono } from 'hono';
// @ts-ignore
import { xmcpHandler } from './.xmcp/adapter/index.js';
const app = new Hono(); app.all('/mcp', (c) => xmcpHandler(c.req.raw, { authInfo: { token: "t", clientId: "c", scopes: [], extra: { role: c.req.header("authorization")?.split(" ")[1] } } }));
setTimeout(() => process.exit(9), 30_000).unref();
for (const mode of [undefined, 'auto'] as const) for (const role of ['user', 'admin']) {
  const client = new Client({ name: 't', version: '1' }, mode ? { versionNegotiation: { mode } } : {});
  await client.connect(new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), { fetch: ((u: any, i: any) => app.request(new Request(u, i))) as any, requestInit: { headers: { authorization: `Bearer ${role}` } } }));
  console.log(`[${role}] protocol`, client.getNegotiatedProtocolVersion?.());
  const t = async (n: string, p: Promise<unknown>) => console.log(' ', n, JSON.stringify(await p.catch((e) => 'THROWN ' + e.message)).slice(0, 220));
  await t('tools', client.listTools().then((r) => r.tools.map((x) => x.name)));
  await t('echo', client.callTool({ name: 'echo', arguments: { text: 'x' } }));
  await t('admin_only call', client.callTool({ name: 'admin_only' }));
  await t('prompts', client.listPrompts().then((r) => r.prompts.map((x) => x.name)));
  await t('prompt get', client.getPrompt({ name: 'p1' }));
  const res = await client.listResources(); await t('resources', Promise.resolve(res.resources.map((x) => x.uri)));
  await t('resource read', client.readResource({ uri: 'test://r1' }));
  await client.close();
}
process.exit(0);
```

<!-- prettier-ignore -->
```text
◇ injected env (0) from .env
[user] protocol 2025-11-25
  tools ["echo"]
  echo {"content":[{"type":"text","text":"user x"}]}
  admin_only call "THROWN Tool admin_only not found"
  prompts []
  prompt get "THROWN Prompt p1 not found"
  resources []
  resource read "THROWN Resource not found: test://r1"
[admin] protocol 2025-11-25
  tools ["admin_only","echo"]
  echo {"content":[{"type":"text","text":"admin x"}]}
  admin_only call {"content":[{"type":"text","text":"ADMIN DATA"}]}
  prompts ["p1"]
  prompt get {"messages":[{"role":"user","content":{"type":"text","text":"ADMIN PROMPT"}}]}
  resources ["test://r1"]
  resource read {"contents":[{"uri":"test://r1","text":"ADMIN RES"}]}
[user] protocol 2026-07-28
  tools ["echo"]
  echo {"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"xmcp server","icons":[],"version":"0.0.1","description":"This MCP server was bootstrapped with xmcp."}},"content":[{"type":"text","text":"user x"}]}
  admin_only call "THROWN Tool admin_only not found"
  prompts []
  prompt get "THROWN Prompt p1 not found"
  resources []
  resource read "THROWN Resource not found: test://r1"
[admin] protocol 2026-07-28
  tools ["admin_only","echo"]
  echo {"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"xmcp server","icons":[],"version":"0.0.1","description":"This MCP server was bootstrapped with xmcp."}},"content":[{"type":"text","text":"admin x"}]}
  admin_only call {"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"xmcp server","icons":[],"version":"0.0.1","description":"This MCP server was bootstrapped with xmcp."}},"content":[{"type":"text","text":"ADMIN DATA"}]}
  prompts ["p1"]
  prompt get {"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"xmcp server","icons":[],"version":"0.0.1","description":"This MCP server was bootstrapped with xmcp."}},"messages":[{"role":"user","content":{"type":"text","text":"
  resources ["test://r1"]
  resource read {"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"xmcp server","icons":[],"version":"0.0.1","description":"This MCP server was bootstrapped with xmcp."}},"ttlMs":0,"cacheScope":"private","contents":[{"uri":"test://
```
