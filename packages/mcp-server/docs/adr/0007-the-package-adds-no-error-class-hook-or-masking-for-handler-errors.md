# The package adds no error class, hook or masking for handler errors

Status: ruled by Ezz on 2026-12-24 in the paper review (#10096): the thrown text reaches the client, as the SDK sends it, for tools, prompts and resources.

## Context

A handler can fail in two ways: it returns `{ isError: true, content }`, or it throws. The SDK turns a throw in a tool into an `isError` result with the thrown message as its text. A throw in a prompt or a resource becomes a JSON-RPC error with the message; its code is -32603, or the code of the SDK's `ProtocolError` when the handler throws one. The SDK changes no word of it (probed on SDK 2.6.0), with one exception. A tool that throws a `ProtocolError` with the code `UrlElicitationRequired` or, on 2026-07-28, `MissingRequiredClientCapability` gives a JSON-RPC error and no result, and on 2026-07-28 the SDK writes its own text for the first.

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

The owner ruled on this for the origin's tools on 2026-11-10, after a survey of 8 frameworks: keep the SDK's default, with no `ToolError` class, no `onError` hook and no masking. That ruling did not name this package, or prompts and resources. On 2026-12-24 he ruled the same for this package and for all three kinds (#10096).

## Decision

- The package has no error class for handlers to throw, no hook for a handler's error, and no masking. A handler returns `isError`, or throws; the SDK does the rest.
- The wrapper around the handler gives the thrown value to the observers and throws the same value again (ADR 0006). That is for the host's log. It is no error hook: nothing an observer returns or throws reaches the client. An observer gets the same error object that the SDK reads next, so a host must not change it: a new `message` on it reaches the client (probed).
- The one error the package throws, `McpDuplicatePrimitiveError`, is for a host that puts its set together wrongly (ADR 0005). `McpObserverFailedWarning` is emitted as a process warning and never thrown (ADR 0006). Neither is for a handler.

What reaches the client, probed on SDK 2.6.0:

| What happens                                    | The client gets                                                                                                                                                                                                         | Outcome for the observer |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| A tool returns `isError: true`                  | that result                                                                                                                                                                                                             | `tool_error`             |
| A tool throws                                   | a result with `isError: true` and the message, word for word; except the SDK's `ProtocolError` with the code `UrlElicitationRequired` and, on 2026-07-28, `MissingRequiredClientCapability`, which stay JSON-RPC errors | `error`                  |
| A prompt or a resource throws                   | a JSON-RPC error with the message, word for word: -32603, or the code of the SDK's `ProtocolError`                                                                                                                      | `error`                  |
| The SDK refuses a tool's input                  | a result with `isError: true` and the SDK's validation text                                                                                                                                                             | no report                |
| The SDK refuses a prompt's arguments            | a JSON-RPC error, -32602, with the SDK's validation text                                                                                                                                                                | no report                |
| An access rule throws (over `createMcpHandler`) | HTTP 500 "Internal server error"; `onerror` gets the error                                                                                                                                                              | no report                |

## Alternatives

- Mask by default and show only a marked error, as the C# SDK does. It stops a leak that nobody thought of. It also hides from the model the text that lets it correct its call, until each author learns the marked class. The owner declined it for the origin's tools.
- Masking as a setting, as fastmcp has. It is one more way to run the same server, for a case that the handler can meet with a `catch`.
- A map from error class to text at the boundary, as sentry-mcp and langfuse have. It is knowledge of one host's errors, so it belongs in that host.
- An `onError` hook that may replace the message. It is masking under another name. To log the cause, the host has the observer, which gets the thrown value.

## Consequences

- A message from a library, such as a database driver, reaches the client and the model word for word. It can hold a table name, a host name or a value. A handler that calls such a library catches the error and writes its own text.
- An observer gets the thrown value, so the host's log can say why a handler threw, and not only that it did. What the host writes there, a secret in the message included, is the host's choice.
- An observer that throws changes nothing for the client: the package catches it and emits a process warning (ADR 0006). An observer that changes the thrown error object does change what the client reads, and the package does not stop it.
- A handler's error looks the same with this package as on the SDK alone, so the SDK's documentation holds here.
- The decision is open to a new need, not to a new opinion: for example, a third tool that maps the errors of one library.

Note, 2026-12-24 (#10096): "word for word" is about a thrown `Error`. A thrown value that is not an `Error`, such as a string, reaches the client word for word for a tool only. For a prompt or a resource the SDK answers "Internal error", because there it reads the `message` of an `Error`. The observer still gets the thrown value itself.
