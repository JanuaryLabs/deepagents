# The package is built at strike two by the owner's ruling and no package here calls it

Status: ruled by Ezz on 2026-12-24 (#10096): public, built now at strike two, token verification stays out, no consumer moves until the framework here is finished. Amended on 2026-12-30: the origin moved on 2026-12-26 by the owner's word (#11453), so point 4 has ended; the older copy in the second private repo has not moved.

## Context

This package has an origin, a server for the Model Context Protocol (MCP) in a private repo. Its framework part is about 400 lines over the official SDK: a tool, prompt or resource as a value, typed request values, one rule for who is offered what, and one report for each call. The origin's older copy, in a second private repo, holds the same code. The owner asked for these primitives as a package in this repo (#10096).

The house rule is the Rule of Three: extract at the third place. It counts knowledge, not lines (count of 2026-12-24, recorded in #10096):

| Knowledge                                  | Places                                                                                                              | What this package does with it                             |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| The whole framework                        | 2                                                                                                                   | builds it, by ruling 2 below                               |
| A tool as a value, mounted by a loop       | 4                                                                                                                   | owns it (ADR 0003, ADR 0005)                               |
| Result helpers (`toolResult`, `toolError`) | 5                                                                                                                   | leaves them out: the SDK writes the text itself (ADR 0002) |
| A hand-written OAuth resource server       | 3 today; the origin and the older copy are one lineage, so #8603 and #8604 count strike 2 with a third private repo | leaves it out, by ruling 3 below                           |

The two places that hold the whole framework are one lineage, so the count alone says wait. `AGENTS.md:9` says it too: "Cite a package call site before proposing new capability." No package in this repo calls this one.

Three checks came first:

| Checked                                   | Verdict                                                                                                                                                                                                  |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Our own packages                          | Gap. No package of zukhruf, deepagents, sdk-it or elt hosts an MCP server. `@deepagents/agent/mcp` is the client side.                                                                                   |
| Node 26.15.0                              | Nothing. No built-in module exports a name with `mcp`, `jsonrpc` or `rpc`.                                                                                                                               |
| npm, `@modelcontextprotocol/server` 2.6.0 | The base, not the layer. It serves, validates and traces, but it has no definition value, no typed request values, no rule that hides and refuses, and nothing that tells a throw from a returned error. |
| npm, everything else                      | No package is the layer. The README gives the reason for each one ([Why not an npm package](../../README.md#why-not-an-npm-package)).                                                                    |

Popular servers write this layer by hand over the SDK:

| Tool       | Shape                                                         | Source                                                                                                                                                       |
| ---------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| umami      | own `defineTool`, a list, and a loop that registers each tool | [tool.ts](https://github.com/umami-software/umami/blob/71b7be542490e6b7b342e4cf6873af592fbc1833/packages/mcp/src/lib/tool.ts#L14)                            |
| langfuse   | own `defineTool` with an action that is checked for each call | [define-tool.ts](https://github.com/langfuse/langfuse/blob/55f7e1053b71db24a712d01f58a1ace1cd9585d0/web/src/features/mcp/core/define-tool.ts#L167)           |
| superset   | own `defineTool(server, def)` with a call event               | [define-tool.ts](https://github.com/superset-sh/superset/blob/aa8b84dbacfce6c1ce42e6a93e4478b1a0d5d99e/packages/mcp/src/define-tool.ts#L129)                 |
| Payload    | own `defineTool({ … }).handler(fn)`                           | [defineTool.ts](https://github.com/payloadcms/payload/blob/c3bb921197a77055b2870b1f63206c935adb3893/packages/plugin-mcp/src/defineTool.ts#L16)               |
| sentry-mcp | own `defineTool`                                              | [define.ts](https://github.com/getsentry/sentry-mcp/blob/33288d3efa85d654970bba7dc13a613c21bcdfcc/packages/mcp-core/src/internal/tool-helpers/define.ts#L32) |
| playwright | own `defineTool`                                              | [tool.ts](https://github.com/microsoft/playwright/blob/2f0ecd695e14ee0ea228030fe382326150d27805/packages/playwright-core/src/tools/backend/tool.ts#L51)      |

These six came from a search for `defineTool`, so they show that the layer is written by hand, not how often.

## Decision

Build `@deepagents/mcp-server` now, in this repo. The owner ruled on 2026-12-24 (#10096):

1. The package is public on npm.
2. Build it now, "though the whole framework is at strike 2" (#10096). This ruling is the exception to `AGENTS.md:9` and to the Rule of Three.
3. OAuth token verification stays out. It keeps the ruling of #8603 and #8604: at a third consumer it goes to a zukhruf package. This package takes a caller that the host has already verified.
4. No consumer moves until the framework here is finished.

The count says when to extract, never what shape the result takes. The design comes from the leading tools and from a probe on SDK 2.6.0, not from the two copies (ADRs 0002 to 0007).

## Alternatives

- Wait for a third place and mirror each fix in both copies. This is what the rule asks for. The owner ruled otherwise.
- Use the SDK alone, with one plain function `(server, deps) => server.registerTool(…)` for each tool. This covers the definition and the request values. It leaves each server to write the rule and the report again, and tmcp shows how the rule goes wrong: its hidden tools still run when they are called (probed on tmcp 1.20.1).
- Adopt xmcp or Effect. Both hide and refuse for all three kinds. xmcp needs its own compiler and file routing. Effect makes each handler an Effect program.
- Put the package in zukhruf. That is the planned home of the OAuth part, at a third consumer. The owner asked for this part here.

## Consequences

- This is the one place where the package does not wait for the Rule of Three. The ruling is its reason, and it is no precedent for other packages.
- Until a consumer moves, only the package's own tests exercise the API. A mistake in its shape shows late.
- The two copies stay where they are and keep their own fixes until the owner says that a consumer moves. A move forces the copy into this design; the design does not bend to the copy.
- The package is public, so npm users can depend on it before our own servers do. A later break has no alias and no deprecation period.
