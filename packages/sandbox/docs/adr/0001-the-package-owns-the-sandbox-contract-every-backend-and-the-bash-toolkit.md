# The package owns the sandbox contract, every backend and the bash toolkit

Status: ruled by Ezz on 2026-12-06 (#7361, the request for the package) and confirmed in the paper review on 2026-12-10.

## Context

Every sandbox lives in `@deepagents/context` today (`packages/context/src/lib/sandbox`, about 9,500 lines without tests). Context is about building and rendering an agent's context: fragments, stores, reminders, `agent()` and `chat()`. Sandboxes are a different concept: a place where commands run, and the tools that reach it. They came from the old `@deepagents/agent` (360602f6, 2026-01-11) and stayed in context; no ADR chose that home.

Users of the sandbox code (2026-12-10):

- `packages/agent` (the Zukhruf runtime): the environments (`SandboxEnvironment`, `StoppableSandboxEnvironment`, `DockerSandboxEnvironment`, `VirtualSandboxEnvironment`), `createBashTool`, `SandboxNotFoundError`.
- `packages/text2sql`: `asStaticWordText`, `defineSubcommandGroup`, `CommandResult`.
- `@deepagents/context` itself: `AgentSandbox` and `SandboxTools` in `agent()`, `chat()`, the engine, resolvers and reminders; `withHostOnlyToolMetadata` in `agent()`.
- `packages/devtool`, `packages/react`, `apps/docs`.

## Decision

`@deepagents/sandbox` (`packages/sandbox`) owns:

- the contract: `SandboxSession`, `ChatSandbox`, `SandboxEnvironment`, `StoppableSandboxEnvironment`, `SandboxNotFoundError`, `CommandResult` and the tool types;
- every backend: Docker, Apple `container`, microsandbox, Daytona, host with the MXC and SRT sandboxers, and virtual (just-bash);
- what the backends share: the container engine bridge, installers, volumes (`gcs`), chat naming;
- the bash toolkit (`createBashTool`, the read-file tool) and `withHostOnlyToolMetadata`;
- strace file changes, subcommand groups, binary bridges and `asStaticWordText`.

The Zukhruf runtime keeps the per-chat lifetime of a sandbox (`defineSandbox`, idle stop), as the parity ledger's row X20 says. Context keeps `agent()`'s `sandbox` option.

The move is a move: no export is renamed, and no behavior changes (ADR 0006).

## Consequences

- `@deepagents/context` loses the sandbox exports and the optional peer dependencies `@daytona/sdk`, `microsandbox`, `@microsoft/mxc-sdk` and `@anthropic-ai/sandbox-runtime`. That settles the sandbox half of #6168.
- An eve sandbox provider (#7360, gap f) gets a home that does not pull in context.
