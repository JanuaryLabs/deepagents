# DeepAgents

DeepAgents is a TypeScript workspace for building agent systems, context-aware
chat flows, and Text2SQL assistants.

## Packages

| Package                        | Purpose                                                                                                                                                                                                               |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@deepagents/compaction`       | Compact AI SDK conversation snapshots into bounded summaries with explicit budgets and provenance.                                                                                                                    |
| `@deepagents/context`          | Store, render, and resolve context fragments; persist chat history; run agents with tools and a sandbox.                                                                                                              |
| `@deepagents/elements`         | Define, validate, and serialize interactive-element catalogs shared by server runtimes and React renderers.                                                                                                           |
| `@deepagents/evals`            | Run LLM evals with datasets, scorers, persistence, and reports.                                                                                                                                                       |
| `@deepagents/agent`            | Declare and run durable background agents with the Zukhruf runtime and its plugins.                                                                                                                                   |
| `@deepagents/providers`        | Call Claude and Codex through a user's own subscription, with per-user accounts and token refresh (`/claude`, `/codex`), or Claude through a Claude Code session (`/claude-code`).                                    |
| `@deepagents/sessions`         | Define what a session is on any engine: conversation tree, turn ids, session errors, tombstones, session read and status events.                                                                                      |
| `@deepagents/team`             | Give an agent the Codex multi-agent tools and the mailbox between agents, over `TeamControl`, the seam an engine implements.                                                                                          |
| `@deepagents/mcp-server`       | Define the tools, prompts and resources of an MCP server as values, decide who is offered each one, report each handler run, and put who called and what each tool was given and returned on the OpenTelemetry spans. |
| `@deepagents/experimental`     | Ship unstable surfaces, such as the coding-agent reminders, before they graduate into stable packages.                                                                                                                |
| `@deepagents/sandbox`          | Run agent commands apart from the host: Docker, Apple container, microsandbox, Daytona, host and virtual sandboxes, and the bash toolkit.                                                                             |
| `@deepagents/text2sql`         | Convert natural language to SQL, index database schemas, and run validated SQL through the package `sql` CLI inside a sandbox.                                                                                        |
| `@deepagents/devtool`          | Serve the Zukhruf development UI and expose correlated trace recording through `@deepagents/devtool/traces`.                                                                                                          |
| `@deepagents/devtool-history`  | Render the reusable DevTool history view for Zukhruf conversations.                                                                                                                                                   |
| `@deepagents/react-input`      | Provide the reusable structured prompt composer used by browser chat surfaces.                                                                                                                                        |
| `@deepagents/react-formatters` | Format dates, durations, bytes, numbers, booleans, and generic display values for React UIs.                                                                                                                          |
| `@deepagents/react-genai`      | Render AI SDK chat flows, trajectories, tools, citations and interactive responses.                                                                                                                                   |

`@deepagents/react-genai` needs the host to import stylesheets and give a
`ClockProvider`. See [its README](./packages/react/genai/README.md).

## React and AI SDK compatibility

`@deepagents/react-genai`, `@deepagents/react-input`, and
`@deepagents/devtool-history` declare React `^19.2.8` as a peer dependency:
19.2.8 or later within React 19. `@deepagents/react-genai` also requires
`react-dom` in the same range, and `@zukhruf/ui` as a peer dependency.

`@deepagents/react-genai` declares `ai@^7.1.8` and
`@ai-sdk/react@^4.0.204` as dependencies. `@deepagents/agent` declares
`@ai-sdk/otel@^1.0.199` for its `opentelemetry` plugin. These ranges allow dependency updates within each
package's major version.

The message contexts are exported from `@deepagents/react-genai` as
`MessagesContext` and `MessageItemContext`. Update imports of `MessagesCtx` and
`MessageItemCtx` to these names; the old names are no longer exported.

## React chat lifecycle

`AgentProvider` from `@deepagents/react-genai` uses the AI SDK's `useChat`
for chat state and stream reconnection. `initialMessages` seeds each new
`chatId`; use `useAgent().setChat(messages)` to replace loaded history.
Changing `chatId` or unmounting the provider stops its active stream.

A submission made while a response is in flight waits in the AI SDK's queue,
`useMessageQueue().messages`, and the queued messages send in order, one per
finished response. `useAgent().submit()` resolves when the server accepts the
turn, when the message is queued, or when the outcome is unknown: a lost POST or
a 5xx keeps the message with Try again. It rejects with `TurnRefusedError` when
the server refuses the turn, and the message leaves the chat. A failed file
upload rejects that submission without sending it. A stop, an error or a
network disconnect holds the queue, even after a successful
`useAgentMessages().resumeStream()`. After a stop or an interrupted answer,
`MessageQueue.Paused` says so and offers Resume (`useMessageQueue().resume()`),
and a send through `ChatComposer` while the queue is held asks whether to clear
the queue first, even while an answer runs; otherwise the next submission clears the current error, joins
the end of the queue, and the held messages send first. Label a queued message
with `persistedPromptOf(message)`, the prompt as the user typed it, and remove
one with `useMessageQueue().remove(id)`.

Set `resume` from `transport.open(chatId)`: it is true while a turn of the
conversation runs on the server, so the chat reconnects to its stream when it
opens, and when a page becomes visible after a network disconnect.
Use `useAgentMessages().resumeStream()` to reconnect manually.
`ZukhrufChatTransport` replays the response from the beginning; the AI SDK
replaces partial assistant output so replayed text is not duplicated.

`onData` receives streamed data parts, including transient parts that are
not stored in message history. `onFinish` can also run after an abort,
disconnect, or error; inspect its `isAbort`, `isDisconnect`, and `isError`
flags before treating the response as successful.

## Current runtime model

Text2SQL chat flows use a real sandbox-installed `sql` command. Install
`@deepagents/text2sql` inside the sandbox, point `TEXT2SQL_ADAPTERS` at an
adapter module, run `sql index` to produce schema fragments, then pass those
fragments with `instructions()` into the `ContextEngine`.

Sandboxes live in `@deepagents/sandbox`. Use `createVirtualSandbox()` from
`@deepagents/sandbox/virtual` for just-bash custom commands,
`createDockerSandbox()` from `@deepagents/sandbox/docker` (chain with
`createBashTool()` from `@deepagents/sandbox` for the AI surface) for
real binaries, and `createSqlCommandHooks()` from Text2SQL when model-driven
bash calls need SQL quote repair, proxy blocking, and formatted-SQL metadata.

## Development

Use the Node.js LTS version selected by `.nvmrc` and its bundled npm:

```bash
nvm install
nvm use
npm ci
```

The root `.npmrc` allows directly declared URL dependencies so npm 12 can
install the workspace's SheetJS `xlsx` development dependency. The root
`package.json` lists allowed dependency install scripts in `allowScripts`.

`tsconfig.base.json` sets `erasableSyntaxOnly` so TypeScript rejects syntax
that Node.js cannot remove when running `.ts` files, such as enums and
constructor parameter properties.

Use Nx targets for package work:

```bash
nx run @deepagents/context:typecheck
nx run @deepagents/text2sql:typecheck
nx run @deepagents/text2sql:test
nx run @deepagents/text2sql:build
```

The Text2SQL test target uses the Node.js test runner. Import package modules
in tests, not relative source paths, so private class identities stay aligned
with built package output.

## Change a package and a repo that uses it

To change a package and a repo that uses it together, push the package to
`main`: the release workflow publishes it (see [MAINTAINERS.md](./MAINTAINERS.md)).
Then install the published version in the other repo:

```bash
npm view @deepagents/<package> version         # the newest version on npm
npm install @deepagents/<package>@<version>    # in the other repo
```

Do not link the package into the other repo. A link runs code that no release
holds, and the other repo can get a second copy of a dependency that both repos
use. A published package holds only its `dist/` build.
