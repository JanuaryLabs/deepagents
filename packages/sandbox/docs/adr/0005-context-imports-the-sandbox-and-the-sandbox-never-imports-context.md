# Context imports the sandbox, and the sandbox never imports context

Status: ruled by Ezz on 2026-12-10 (#7742). Prepared in 3d506ca7: no file under `packages/context/src/lib/sandbox` imports a relative path outside that folder.

## Context

Before 3d506ca7 the imports went both ways. Context's `agent.ts`, `chat.ts`, `engine.ts`, `resolvers/types.ts` and the reminder types import `AgentSandbox` and `SandboxTools`. The sandbox's `bash-tool.ts` imported `withHostOnlyToolMetadata` from context's `tool-output.ts`.

`withHostOnlyToolMetadata` gives every tool that has no `toModelOutput` a default one that drops the result's top-level `meta`. A probe on 2026-12-10 gave a bash tool a text2sql-style hook that returns `meta.formattedSql`:

| Path                                                                     | Did the model see `formattedSql`?    |
| ------------------------------------------------------------------------ | ------------------------------------ |
| AI SDK `generateText` with the tools as `createBashTool` builds them     | no                                   |
| AI SDK `generateText` with the tools but without `createBashTool`'s wrap | yes                                  |
| context `agent()`, with or without the wrap                              | no: `agent()` wraps every tool again |

The AI SDK has no replacement: `toModelOutput` is per tool, and the new `Tool.metadata` / `toolMetadata` is static data about the tool, copied onto every call (ai 7.1.4, checked 2026-12-10; row C44).

## Decision

- `@deepagents/context` depends on `@deepagents/sandbox`. The sandbox package never imports context.
- `withHostOnlyToolMetadata` is a root export of `@deepagents/sandbox`. `createBashTool` keeps its own wrap, because a caller of the AI SDK that never uses `agent()` needs it. Context's `agent()` imports it from the sandbox package for its other tools.

## Consequences

- #7264 removed `withHostOnlyToolMetadata` from context's exports when its last outside caller left. It is public again, now with a caller in another package (context).
- The test that pins the direct path, `bash-tool.integration.test.ts` (the `generateText` case at lines 277 to 304 today), moves with the package unchanged.
