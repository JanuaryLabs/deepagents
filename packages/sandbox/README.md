# @deepagents/sandbox

> **Design for review (#7361, 2026-12-10).** This folder holds the API on paper and nothing else. The code still lives in `@deepagents/context` (`packages/context/src/lib/sandbox`). It moves only after the review.

Places where an agent's commands run, apart from the host, and the tools that reach them. Each sandbox is an AI SDK sandbox session (`Experimental_SandboxSession`), so `agent()` and the AI SDK's `generateText` take it as they are.

## Scope

| Now (first release)                                                                                                                         | Later                                                      | Never                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| The contract: `SandboxSession`, `ChatSandbox`, `SandboxEnvironment`, `StoppableSandboxEnvironment`, `SandboxNotFoundError`, `CommandResult` | An eve sandbox provider over these backends (#7360, gap f) | A factory that picks a backend for the caller (memory: no backend-bundling factories)          |
| Backends: Docker, Apple `container`, microsandbox, Daytona, host (MXC, SRT), virtual (just-bash)                                            | Dokploy Sandboxes (#6379)                                  | A sandbox's per-chat lifetime and idle stop: the Zukhruf runtime owns them (parity ledger X20) |
| The container engine bridge, installers, volumes (`gcs`)                                                                                    |                                                            | `agent()` and `chat()`: `@deepagents/context` owns them                                        |
| The bash toolkit (`createBashTool`, the read-file tool) and `withHostOnlyToolMetadata`                                                      |                                                            |                                                                                                |
| strace file changes, subcommand groups, binary bridges, `asStaticWordText`                                                                  |                                                            |                                                                                                |

## Run a command in a one-off sandbox

```ts
import { pkg } from '@deepagents/sandbox';
import { createDockerSandbox } from '@deepagents/sandbox/docker';

await using sandbox = await createDockerSandbox({ installers: [pkg(['jq'])] });
const { stdout } = await sandbox.run({ command: 'jq --version' });
```

## Give an agent a sandbox

```ts
import { agent } from '@deepagents/context';
import { createBashTool, pkg } from '@deepagents/sandbox';
import { createDockerSandbox } from '@deepagents/sandbox/docker';

const backend = await createDockerSandbox({
  installers: [pkg(['curl', 'jq'])],
});
const sandbox = await createBashTool({ sandbox: backend });
const assistant = agent({ name: 'Assistant', sandbox, model, context });
```

`createBashTool` returns `{ bash, tools, sandbox }`: the tools the model sees (`bash`, `readFile`, `writeFile`) and the session the AI SDK passes to each tool as `experimental_sandbox`.

## Give each chat its own sandbox

```ts
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

const environment = new DockerSandboxEnvironment({
  namespace: 'support',
  image: 'node:24',
});
await using chatSandbox = await environment.open({ chatId, userId });
```

`open` attaches to the chat's sandbox when it runs, starts it when it is stopped, and creates it when there is none. Two processes that open the same chat at once get the same sandbox. `stop(chat)` keeps its files; `delete(chat)` removes it. After `delete`, every handle opened before it rejects with `SandboxNotFoundError`.

## Keep host data out of the model

A bash hook may return `meta`. The host keeps it in the tool result; the model never sees it. `createBashTool`'s tools already filter it, and so does context's `agent()` for every tool. A host that builds its own tools filters them the same way:

```ts
import { withHostOnlyToolMetadata } from '@deepagents/sandbox';

const tools = withHostOnlyToolMetadata({ lookup, search });
```

## Imports

| Import                                | Exports                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@deepagents/sandbox`                 | the contract types; `SandboxNotFoundError`; `createBashTool`, `BashException`, `withHostOnlyToolMetadata`, `shellQuote`; the tool types (`BashToolInput`, `CreateBashToolOptions`, `AgentSandbox`, `BashToolkit`, …); the container engine bridge (`ContainerEngine`, `ChatContainerEngine`, `ContainerfileStrategy`, `RuntimeStrategy`, `ContainerSandboxError`, the volume types); the installers (`pkg`, `npm`, `pip`, `urlBinary`, `githubRelease`, `bin`) and their errors (`InstallError`, `PackageInstallError`, `MissingRuntimeError`) |
| `@deepagents/sandbox/docker`          | `createDockerSandbox`, `useSandbox`, `DockerSandboxEnvironment`, `DockerEngine`, `ComposeStrategy`, `gcs`, the Docker option types, `DockerSandboxError` and its subclasses                                                                                                                                                                                                                                                                                                                                                                    |
| `@deepagents/sandbox/apple-container` | `createAppleContainerSandbox`, `useAppleContainerSandbox`, `AppleContainerSandboxEnvironment`, `appleEngine`, the option and volume types, `AppleContainerSandboxError` and its subclasses                                                                                                                                                                                                                                                                                                                                                     |
| `@deepagents/sandbox/microsandbox`    | `createMicrosandboxSandbox`, `MicrosandboxSandboxEnvironment`, `MICROSANDBOX_DEFAULT_DESTINATION`, `MicrosandboxSandboxError` and its subclasses                                                                                                                                                                                                                                                                                                                                                                                               |
| `@deepagents/sandbox/daytona`         | `createDaytonaSandbox`, `DaytonaSandboxEnvironment`, `DaytonaSandboxError`, `DaytonaCreationError`                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `@deepagents/sandbox/host`            | `createHostSandbox`, `HostSandboxEnvironment`, the sandboxer types (`HostSandboxer`, `HostConfinement`, …), `HostSandboxError`, `HostSandboxNotAvailableError`                                                                                                                                                                                                                                                                                                                                                                                 |
| `@deepagents/sandbox/mxc`             | `mxc()`, `MxcPolicy`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `@deepagents/sandbox/srt`             | `srt()`, `SrtPolicy`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `@deepagents/sandbox/virtual`         | `createVirtualSandbox`, `VirtualSandboxEnvironment`, `defineSubcommandGroup`, `repairQuotedArg`, `stripQuoteArtifacts`, `buildSubcommandRepair`, `createBinaryBridges`, `asStaticWordText`, `asStaticWordPartText`                                                                                                                                                                                                                                                                                                                             |
| `@deepagents/sandbox/strace`          | everything of today's `@deepagents/context/sandbox/strace`, plus `withStraceFileChanges`, `FileChange`, `FileChangeOp`                                                                                                                                                                                                                                                                                                                                                                                                                         |

Every name is today's name (ADR 0006). The root imports no backend SDK (ADR 0002), and each class exists once across the subpaths (ADR 0003).

## What a call does underneath

| Call                                      | Underneath                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createBashTool({ sandbox })`             | `@ai-sdk/tool-bash` validates the options and writes the description; our `execute` runs the command with the before and after hooks, cuts output at `maxOutputLength`, writes tee files and merges `meta`; then `withHostOnlyToolMetadata` wraps the tools                                                                                          |
| `new DockerSandboxEnvironment(options)`   | no I/O                                                                                                                                                                                                                                                                                                                                               |
| `environment.open(chat)`                  | connects one shared engine client (`@zukhruf/docker`; `DOCKER_HOST`, a Docker context or `ssh://`), names the container from the namespace and chat id, then attaches, starts or creates it, and runs `readiness`. A chat container takes no installers: a second process could attach before they finish, so what a chat needs belongs in its image |
| `chatSandbox.close()`                     | releases this process's hold on the engine client; the container keeps running                                                                                                                                                                                                                                                                       |
| `environment.stop(chat)` / `delete(chat)` | `docker stop` / `docker rm -f`                                                                                                                                                                                                                                                                                                                       |
| `createVirtualSandbox()`                  | a just-bash shell over an in-memory file system, through `@ai-sdk/sandbox-just-bash`                                                                                                                                                                                                                                                                 |
| `agent({ sandbox })` (in context)         | gives the model `sandbox.tools`, passes `sandbox.sandbox` to the AI SDK as `experimental_sandbox`, and wraps every tool with `withHostOnlyToolMetadata`                                                                                                                                                                                              |

## Errors

| Error                                                                                                                                                  | When                                                      | What the caller does                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- | ------------------------------------------ |
| `SandboxNotFoundError`                                                                                                                                 | the sandbox behind a handle was deleted                   | close the handle and open the chat again   |
| `BashException`                                                                                                                                        | a tool-level failure the model should see                 | nothing: the tool returns it as the result |
| `InstallError`, `PackageInstallError`, `MissingRuntimeError`                                                                                           | an installer failed at creation                           | fix the image or the installer list        |
| `DockerSandboxError` and subclasses (`DockerNotAvailableError`, `ContainerCreationError`, `Volume*Error`, `DockerfileBuildError`, `ComposeStartError`) | Docker is missing or refused a step                       | per class                                  |
| `AppleContainerSandboxError` and subclasses                                                                                                            | as Docker, for Apple `container`                          | per class                                  |
| `MicrosandboxSandboxError`, `MicrosandboxNotAvailableError`, `MicrosandboxCreationError`                                                               | as Docker, for microsandbox                               | per class                                  |
| `DaytonaSandboxError`, `DaytonaCreationError`                                                                                                          | the Daytona API refused                                   | per class                                  |
| `HostSandboxError`, `HostSandboxNotAvailableError`                                                                                                     | the sandboxer is missing or a path leaves the chat folder | per class                                  |
| `StraceUnavailableError`                                                                                                                               | strace cannot trace in this sandbox                       | run without file changes                   |

## The same concepts in other systems

| Here                                                | AI SDK                                                                          | Others                                                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `SandboxSession`                                    | `Experimental_SandboxSession` (`@ai-sdk/provider-utils`)                        | eve `SandboxSession`; TanStack `SandboxHandle`                                                          |
| `SandboxEnvironment.open` (attach, start or create) | harness splits it: `createSession` never resumes, `resumeSession` never creates | containerd Sandbox API and Kubernetes CRI `RunPodSandbox` create; Vercel Sandbox `Sandbox.get` attaches |
| `stop` / `delete`                                   | harness `stop` / `destroy`                                                      | `docker stop` / `docker rm`                                                                             |
| backends                                            | `@ai-sdk/sandbox-vercel`, `@ai-sdk/sandbox-just-bash`                           | eve providers; `@tanstack/ai-sandbox-docker`; E2B; Daytona                                              |
| `createBashTool`                                    | `@ai-sdk/tool-bash` (we compose it)                                             |                                                                                                         |

## Why not an npm package

We checked 11 community adapters on 2026-12-10. None reads `maxOutputLength`, and none attaches-or-creates by key. ADR 0004 has the table, per backend.

## Who uses what

| User                                              | Uses                                                                                                                                                                    |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@deepagents/context`                             | `AgentSandbox`, `SandboxTools`, `withHostOnlyToolMetadata`                                                                                                              |
| `@deepagents/agent` (Zukhruf)                     | the environments, `ChatSandbox`, `SandboxContext`, `SandboxNotFoundError`, `createBashTool`, `VirtualSandboxEnvironment` and `DockerSandboxEnvironment` in tests, `gcs` |
| `@deepagents/text2sql`                            | `asStaticWordText`, `defineSubcommandGroup`, `CommandResult`                                                                                                            |
| `packages/devtool`, `packages/react`, `apps/docs` | a few types and the docs pages `sandbox.mdx`, `docker-sandbox.mdx`, `apple-container-sandbox.mdx`, `microsandbox-sandbox.mdx`, `architecture-sandbox.mdx`               |

## What changes for a caller

Before:

```ts
import {
  DockerSandboxEnvironment,
  SandboxNotFoundError,
  createBashTool,
  pkg,
} from '@deepagents/context';
import { buildTracedCommand } from '@deepagents/context/sandbox/strace';
```

After:

```ts
import { SandboxNotFoundError, createBashTool, pkg } from '@deepagents/sandbox';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';
import { buildTracedCommand } from '@deepagents/sandbox/strace';
```

`@deepagents/context` keeps no re-export. Consumer repos (Meddit, dynamic-subagents, text2sql) move when they upgrade; each gets a backlog item with this map.
