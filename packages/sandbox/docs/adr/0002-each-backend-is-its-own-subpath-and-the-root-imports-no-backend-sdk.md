# Each backend is its own subpath, and the root imports no backend SDK

Status: ruled by Ezz on 2026-12-10 in the paper review (#7361): a subpath per backend, over one root or subpaths only for optional SDKs.

## Context

`@deepagents/context` exports every backend from its root today. Its root type declarations import `@daytona/sdk`, `@daytona/sdk/v2` and the other optional peers (#6168), and its root bundle carries every backend.

What the leaders do:

| Tool        | Shape                                                                                                                                 | Source                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| AI SDK      | one package per adapter: `@ai-sdk/sandbox-vercel`, `@ai-sdk/sandbox-just-bash`; the bash tool is another package, `@ai-sdk/tool-bash` | npm, 1.0.206 (2026-12-09)                                             |
| TanStack AI | a core package `@tanstack/ai-sandbox` and one per backend, `@tanstack/ai-sandbox-docker`                                              | npm, 1.7.2 / 1.1.1                                                    |
| eve         | one package; providers in `src/sandbox/providers/*`, chosen by config                                                                 | eve src/sandbox/providers/docker.ts:22 (docs/aisdk-parity.md row C36) |
| This repo   | one package with subpaths: `@deepagents/context/browser`, `/tracing`, `/telemetry`, `/sandbox/strace`                                 | packages/context/package.json                                         |

## Decision

One package, with one subpath per backend. The root holds what every backend and every host needs, and imports no backend SDK.

| Import                                | Holds                                                                                                                                                                                                                                                                   | Own dependency                                  |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `@deepagents/sandbox`                 | the contract, the bash toolkit, `withHostOnlyToolMetadata`, `BashException`, `shellQuote`, the container engine bridge (`ContainerEngine`, `ChatContainerEngine`, `ContainerfileStrategy`, `RuntimeStrategy`, `ContainerSandboxError`), the installers and their errors | `ai`, `@ai-sdk/tool-bash`, `just-bash`, `zod`   |
| `@deepagents/sandbox/docker`          | `DockerEngine`, `DockerSandboxEnvironment`, `createDockerSandbox`, `useSandbox`, the Docker errors, `gcs`                                                                                                                                                               | `@zukhruf/docker`                               |
| `@deepagents/sandbox/apple-container` | `AppleContainerSandboxEnvironment`, `createAppleContainerSandbox`, `appleEngine`, its errors                                                                                                                                                                            | the `container` CLI                             |
| `@deepagents/sandbox/microsandbox`    | `MicrosandboxSandboxEnvironment`, `createMicrosandboxSandbox`, its errors                                                                                                                                                                                               | `microsandbox` (optional peer)                  |
| `@deepagents/sandbox/daytona`         | `DaytonaSandboxEnvironment`, `createDaytonaSandbox`, its errors                                                                                                                                                                                                         | `@daytona/sdk` (optional peer)                  |
| `@deepagents/sandbox/host`            | `HostSandboxEnvironment`, `createHostSandbox`, the host errors                                                                                                                                                                                                          | none                                            |
| `@deepagents/sandbox/mxc`             | `mxc()`                                                                                                                                                                                                                                                                 | `@microsoft/mxc-sdk` (optional peer)            |
| `@deepagents/sandbox/srt`             | `srt()`                                                                                                                                                                                                                                                                 | `@anthropic-ai/sandbox-runtime` (optional peer) |
| `@deepagents/sandbox/virtual`         | `VirtualSandboxEnvironment`, `createVirtualSandbox`, `defineSubcommandGroup` and its repair helpers, `createBinaryBridges`, `asStaticWordText`, `asStaticWordPartText`                                                                                                  | `@ai-sdk/sandbox-just-bash`                     |
| `@deepagents/sandbox/strace`          | everything of today's `@deepagents/context/sandbox/strace`, plus `withStraceFileChanges` and `FileChange`                                                                                                                                                               | none                                            |

The rule has no exceptions: a backend is a subpath, whether its SDK is optional or not. The root has no backend.

## Consequences

- A host that uses only Docker never loads or type-checks Daytona, microsandbox, MXC or SRT.
- A host writes two imports where it wrote one: the root for the contract and tools, and a subpath for its backend.
- The installer errors (`InstallError`, `PackageInstallError`, `MissingRuntimeError`, `InstallKind`, `InstallErrorOptions`) move out of `docker-sandbox-errors.ts` and into the installers, because Apple `container` uses them too. Their names do not change.
- Subpaths share classes such as `SandboxNotFoundError`. ADR 0003 keeps one copy of each.
