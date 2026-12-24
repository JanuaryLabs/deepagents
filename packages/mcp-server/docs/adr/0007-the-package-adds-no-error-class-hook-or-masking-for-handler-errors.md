# The package adds no error class, hook or masking for handler errors

Status: proposed for review (#10096, 2026-12-24).

## Context

A handler can fail in two ways: it returns `{ isError: true, content }`, or it throws. The SDK turns a throw in a tool into an `isError` result with the thrown message as its text. A throw in a prompt or a resource becomes a JSON-RPC error with the message; its code is -32603, or the code of the SDK's `ProtocolError` when the handler throws one. The SDK changes no word of it (probed on SDK 2.6.0).

The leaders split on that message:

| Tool             | Shape                                                                                    | Source                                                                                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TS SDK v2        | word for word                                                                            | [mcp.ts](https://github.com/modelcontextprotocol/typescript-sdk/blob/09a097deb995baa66467bf044d21b62c1f9a0eef/packages/server/src/server/mcp.ts#L367)                            |
| Go SDK           | word for word                                                                            | [server.go](https://github.com/modelcontextprotocol/go-sdk/blob/efaaa89e081427590ed1b6bb085666495a83c148/mcp/server.go#L456)                                                     |
| superset         | word for word                                                                            | [define-tool.ts](https://github.com/superset-sh/superset/blob/aa8b84dbacfce6c1ce42e6a93e4478b1a0d5d99e/packages/mcp/src/define-tool.ts#L181)                                     |
| umami            | "Error (code): message"                                                                  | [tool.ts](https://github.com/umami-software/umami/blob/71b7be542490e6b7b342e4cf6873af592fbc1833/packages/mcp/src/lib/tool.ts#L45)                                                |
| fastmcp (Python) | word for word with a prefix; masked by the setting `mask_error_details`; own `ToolError` | [server.py](https://github.com/jlowin/fastmcp/blob/cbd0fbe9544985c55282c279ed64cd4fdae57789/fastmcp_slim/fastmcp/server/server.py#L1950)                                         |
| sentry-mcp       | formatted by the class of the error                                                      | [server.ts](https://github.com/getsentry/sentry-mcp/blob/33288d3efa85d654970bba7dc13a613c21bcdfcc/packages/mcp-core/src/server.ts#L641)                                          |
| C# SDK           | masked, unless the error is an `McpException`                                            | [McpServerImpl.cs](https://github.com/modelcontextprotocol/csharp-sdk/blob/0dd2cf46329d74658ba3e14291c40d389f6ff5a3/src/ModelContextProtocol.Core/Server/McpServerImpl.cs#L1808) |
| Effect           | an unexpected failure is "Internal error"; a reporter gets the cause                     | [McpServer.ts](https://github.com/Effect-TS/effect/blob/dae59779ac627a6c5ba76f1f6e9a5977d52aa2ac/packages/effect/src/ai/McpServer.ts#L849)                                       |
| langfuse         | mapped by class; an unknown one is "An unexpected error occurred."                       | [error-formatting.ts](https://github.com/langfuse/langfuse/blob/55f7e1053b71db24a712d01f58a1ace1cd9585d0/web/src/features/mcp/core/error-formatting.ts#L115)                     |

The owner ruled on this for the origin's tools on 2026-11-10, after a survey of 8 frameworks: keep the SDK's default, with no `ToolError` class, no `onError` hook and no masking. That ruling did not name this package, or prompts and resources. This ADR proposes the same for this package and for all three kinds, for the owner's ruling.

## Decision

- The package has no error class for handlers to throw, no hook for a handler's error, and no masking. A handler returns `isError`, or throws; the SDK does the rest.
- The wrapper around the handler notes that it threw and rethrows the same error (ADR 0006).
- The package's two error classes, `McpDuplicatePrimitiveError` and `McpPrimitivesAlreadyRegisteredError`, are for a host that puts its server together wrongly (ADR 0005). No handler throws them.

What reaches the client, probed on SDK 2.6.0:

| What happens                                    | The client gets                                                                                    | Outcome on the event |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------- |
| A tool returns `isError: true`                  | that result                                                                                        | `tool-error`         |
| A tool throws                                   | a result with `isError: true` and the message, word for word                                       | `error`              |
| A prompt or a resource throws                   | a JSON-RPC error with the message, word for word: -32603, or the code of the SDK's `ProtocolError` | `error`              |
| The SDK refuses a tool's input                  | a result with `isError: true` and the SDK's validation text                                        | `invalid-input`      |
| The SDK refuses a prompt's arguments            | a JSON-RPC error, -32602, with the SDK's validation text                                           | `invalid-input`      |
| An access rule throws (over `createMcpHandler`) | HTTP 500 "Internal server error"; `onerror` gets the error                                         | no event             |

## Alternatives

- Mask by default and show only a marked error, as the C# SDK does. It stops a leak that nobody thought of. It also hides from the model the text that lets it correct its call, until each author learns the marked class. The owner declined it for the origin's tools.
- Masking as a setting, as fastmcp has. It is one more way to run the same server, for a case that the handler can meet with a `catch`.
- A map from error class to text at the boundary, as sentry-mcp and langfuse have. It is knowledge of one host's errors, so it belongs in that host.
- An `onError` hook. The call event already says `error`, and a host that needs the error object catches it in its handler.

## Consequences

- A message from a library, such as a database driver, reaches the client and the model word for word. It can hold a table name, a host name or a value. A handler that calls such a library catches the error and writes its own text.
- The event never holds the message (ADR 0006), so the log shows that a tool threw but not why. The host logs the cause in the handler.
- A handler's error looks the same with this package as on the SDK alone, so the SDK's documentation holds here.
- Once the owner rules, the decision is open to a new need, not to a new opinion: for example, a third tool that maps the errors of one library.
