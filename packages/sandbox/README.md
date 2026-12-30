# @deepagents/sandbox

> **Design ruled on 2026-12-10 (#7361); the package is public.** The code lives in this package (built 2026-12-10).

Places where an agent's commands run, apart from the host, and the tools that reach them. Each sandbox is an AI SDK sandbox session (`Experimental_SandboxSession`), so `agent()` and the AI SDK's `generateText` take it as they are.

## Scope

| Now (first release)                                                                                                                                                                                                                                                            | Later                                                                                                                                    | Never                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| The contract: `SandboxSession`, `ChatSandbox`, `SandboxEnvironment`, `StoppableSandboxEnvironment`, `SandboxFilesEnvironment`, `SandboxFiles`, `SandboxTemplateEnvironment`, `SandboxNotFoundError`, `SandboxNotRunningError`, `SandboxTemplateNotFoundError`, `CommandResult` | (the eve sandbox provider over these backends is built outside this package, as `DeepagentsSandbox` in `@deepagents/eve/sandbox`, #8799) | A factory that picks a backend for the caller (memory: no backend-bundling factories)          |
| Backends: Docker, Apple `container`, microsandbox, Daytona, host (MXC, SRT), virtual (just-bash)                                                                                                                                                                               | Dokploy Sandboxes (#6379)                                                                                                                | A sandbox's per-chat lifetime and idle stop: the Zukhruf runtime owns them (parity ledger X20) |
| The container engine bridge, installers, volumes (`gcs`)                                                                                                                                                                                                                       |                                                                                                                                          | `agent()` and `chat()`: `@deepagents/context` owns them                                        |
| The bash toolkit (`createBashTool`, the read-file tool) and `withHostOnlyToolMetadata`                                                                                                                                                                                         |                                                                                                                                          |                                                                                                |
| strace file changes, subcommand groups, binary bridges, `asStaticWordText`                                                                                                                                                                                                     |                                                                                                                                          |                                                                                                |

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

`open` attaches to the chat's sandbox when it runs, starts it when it is stopped, and creates it when there is none. Two processes that open the same chat at once get the same sandbox. `resume(chat)` attaches or starts the same way and never creates: it rejects with `SandboxNotFoundError` when the chat has no sandbox. `stop(chat)` keeps its files; `delete(chat)` removes it. After `delete`, every handle opened before it rejects with `SandboxNotFoundError`.

`resume` finds the sandbox from the namespace and the chat id alone, so a fresh environment in another process reaches it. Two backends limit that: Daytona finds it through its search, which lags a create by a few seconds, so a `resume` in that window rejects although the sandbox exists; a virtual sandbox lives only in the environment object that opened it, so any other environment rejects.

### Reach a chat's files without running its sandbox

```ts
await environment.create({ chatId, userId });
await using files = await environment.files({ chatId, userId });
await files.writeBinaryFile({ path: 'uploads/photo.png', content });
```

`files(chat)` gives `readBinaryFile`, `writeBinaryFile` and `stat` of the chat's sandbox in any state, and never creates or starts it or runs a command in it: when the chat has no sandbox, it rejects with `SandboxNotFoundError`, as `resume` does, so a read of a chat without a sandbox leaves nothing behind. `create(chat)` makes the chat's sandbox without starting it when there is none, and leaves an existing one as it is, so the next `open` starts it with the files written through `files`. A path that only a command reaches, such as a Docker tmpfs mount or `/proc`, rejects with `SandboxNotRunningError` while the sandbox does not run. Docker (`docker create` and the Engine API's archive requests, which reach a stopped or never-started container), host (the chat's folder, in this process) and virtual (the in-memory files) implement `SandboxFilesEnvironment`. Apple `container` copies files only in a running container, and microsandbox reaches a stopped sandbox's volumes but not its root filesystem, so neither does: a host that must not start a sandbox types its option as `SandboxFilesEnvironment`, and the compiler refuses them.

### Start chat sandboxes from a template

```ts
const template = await environment.buildTemplate({
  key: 'skills-v3',
  prepare: async (sandbox) => {
    await sandbox.writeTextFile({ path: 'AGENTS.md', content: instructions });
    await sandbox.run({ command: 'npm install -g prettier' });
  },
});
await using chatSandbox = await environment
  .withTemplate(template)
  .open({ chatId, userId });
```

A template is a sandbox set up once and captured, which each new chat sandbox starts as. `buildTemplate` runs `prepare` in a build sandbox of no chat, captures it and resolves to the template's name; when the template of the key on the environment's base already exists, it resolves to that name and runs nothing. Concurrent builds of one key, in one process or several, run `prepare` once: the others wait for that build. A build whose `prepare` rejects leaves no template, so the next build of the key runs it again. `withTemplate(template)` gives the same environment, with the same namespace and so the same chat sandboxes, whose `open` creates a missing chat sandbox from the template; an existing one keeps what it was created from. A template that does not exist rejects the create with `SandboxTemplateNotFoundError`.

Docker implements `SandboxTemplateEnvironment`: the build container `sandbox-template-<hash>-build` starts from the environment's image or Dockerfile image, mounts no volume and runs no `readiness`; it is committed (`docker commit`) to `sandbox-template:<hash>`, a hash of that image, `platform` and the key, and removed. The build holds the key with a lease of `@zukhruf/docker-lease`, a small container of the same image that ends with the process that builds, also when it is killed. So a build needs no other image, and beside Bash the environment's image needs `sh`, `cat`, `head`, `timeout` and `mkfifo` on its `PATH`; a build on an image without one of them rejects with `ContainerCreationError`. The build container runs in the process namespace of that lease, so the kernel ends it too, the engine removes both, and the next build of the key goes on. For the same reason `prepare` sees the processes of the lease and can end them. A build that loses its lease while `prepare` runs makes no template: it rejects with `LeaseLostError` and does not wait for the rest of `prepare`, or with the error of `prepare` when that comes first. A build that loses it after `prepare` ended rejects with `LeaseLostError` or makes the complete template; when the loss made the commit fail, the error of the engine is the `cause`. A process that is killed between the create and the start of the build container leaves it in the state `created`, and the next build of the key removes it. The build container ignores `RestartPolicy`, `PidMode` and `Init` of the environment's `container.HostConfig`. A template lives on the engine that built it and is never pulled. Images have no owner: the host removes a template it no longer uses (`docker image rm`).

`chat.userId` is the user the chat belongs to. The environment hands it to its per-chat callbacks (`customCommands`, `volumes`, a host sandboxer's `policy`), so a command can act as that user; it never names or finds the sandbox, which is the chat's alone.

## Keep host data out of the model

A bash hook may return `meta`. The host keeps it in the tool result; the model never sees it. `createBashTool`'s tools already filter it, and so does context's `agent()` for every tool. A host that builds its own tools filters them the same way:

```ts
import { withHostOnlyToolMetadata } from '@deepagents/sandbox';

const tools = withHostOnlyToolMetadata({ lookup, search });
```

## Imports

| Import                                | Exports                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@deepagents/sandbox`                 | the contract types; `SandboxNotFoundError`, `SandboxNotRunningError`, `SandboxTemplateNotFoundError`; `createBashTool`, `BashException`, `withHostOnlyToolMetadata`; the tool types (`BashToolInput`, `CreateBashToolOptions`, `AgentSandbox`, `BashToolkit`, …); the container engine bridge (`ContainerEngine`, `ChatContainerEngine`, `UnstartedChatContainerEngine`, `TemplateContainerEngine`, `TemplateBuild`, `TemplateEngineContainer`, `ChatIdentity`, `Presence`, `ContainerfileStrategy`, `RuntimeStrategy`, `ContainerSandboxError`, the volume types); the installers (`pkg`, `npm`, `pip`, `urlBinary`, `githubRelease`, `bin`) and their errors (`InstallError`, `PackageInstallError`, `MissingRuntimeError`) |
| `@deepagents/sandbox/docker`          | `createDockerSandbox`, `useSandbox`, `DockerSandboxEnvironment`, `DockerEngine`, `DockerEngineImages`, `ComposeStrategy`, `gcs`, the Docker option types, `DockerSandboxError` and its subclasses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `@deepagents/sandbox/apple-container` | `createAppleContainerSandbox`, `useAppleContainerSandbox`, `AppleContainerSandboxEnvironment`, `appleEngine`, the option and volume types, `AppleContainerSandboxError` and its subclasses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `@deepagents/sandbox/microsandbox`    | `createMicrosandboxSandbox`, `MicrosandboxSandboxEnvironment`, `MICROSANDBOX_DEFAULT_DESTINATION`, `MicrosandboxSandboxError` and its subclasses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `@deepagents/sandbox/daytona`         | `createDaytonaSandbox`, `DaytonaSandboxEnvironment`, `DaytonaSandboxError`, `DaytonaCreationError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `@deepagents/sandbox/host`            | `createHostSandbox`, `HostSandboxEnvironment`, the sandboxer types (`HostSandboxer`, `HostConfinement`, …), `HostSandboxError`, `HostSandboxNotAvailableError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `@deepagents/sandbox/mxc`             | `mxc()`, `MxcPolicy`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `@deepagents/sandbox/srt`             | `srt()`, `SrtPolicy`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `@deepagents/sandbox/virtual`         | `createVirtualSandbox`, `VirtualSandboxEnvironment`, `defineSubcommandGroup`, `repairQuotedArg`, `stripQuoteArtifacts`, `buildSubcommandRepair`, `createBinaryBridges`, `asStaticWordText`, `asStaticWordPartText`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `@deepagents/sandbox/strace`          | everything that was `@deepagents/context/sandbox/strace` until #7361, plus `withStraceFileChanges`, `FileChange`, `FileChangeOp`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

Every name is today's name (ADR 0006). The root imports no backend SDK (ADR 0002), and each class exists once across the subpaths (ADR 0003).

## Backend notes

For same-host Linux Docker daemons, `gcs({ hostPath, mountPath })` provides a
typed bind-volume helper over a host `gcsfuse` mount. For remote daemons, keep
cloud wiring in the daemon/plugin layer and attach the resulting named volume.

`createDaytonaSandbox(daytona.v2, options)` takes a Daytona v2 client and the
SDK's own create options. It always creates its own sandbox, and `dispose()`
deletes it. A chat's sandbox, which outlives the process, comes from
`new DaytonaSandboxEnvironment(daytona.v2, { namespace, ...options }).open(chat)`.

### Host sandboxes: no Docker and no virtualization

`createHostSandbox({ sandbox })` and `HostSandboxEnvironment` run each command
as a new process on the host, which the sandboxer `sandbox` confines. They
need no Docker, image or hardware virtualization. There is no image either:
commands use the host's own programs. Each sandboxer keeps its tool's own
policy, so what it can do differs:

|               | `mxc()` ([MXC](https://github.com/microsoft/mxc), `@microsoft/mxc-sdk`)                | `srt()` ([SRT](https://github.com/anthropics/sandbox-runtime), `@anthropic-ai/sandbox-runtime`) |
| ------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Confines with | Seatbelt on macOS (Apple silicon), bubblewrap on Linux                                 | Seatbelt on macOS, bubblewrap on Linux (with `socat` and `ripgrep`)                             |
| Commands read | the chat's folders, the system's own (`/etc`, `/usr`) and the paths the policy lists   | the host, except the user's home, the other chats' folders and what the policy denies           |
| Network       | denied unless the policy allows egress: to every host, or by destination CIDR and port | only the domains in the policy's `allowedDomains`, through SRT's proxy                          |
| Variables     | MXC's own (`PATH=/usr/bin:/bin:/usr/sbin:/sbin`), `HOME`, `TMPDIR`                     | the host's `PATH`, `HOME`, `TMPDIR`, SRT's proxy settings                                       |
| Policy        | MXC's request: `filesystem`, `network`, `environment`, `containment`                   | SRT's configuration: `filesystem`, `credentials`, its switches, and `allowedDomains`            |
| Needs         | Node 24 or later                                                                       | Node 22.12 or later; one SRT configuration per process                                          |

```ts
import { HostSandboxEnvironment } from '@deepagents/sandbox/host';
import { srt } from '@deepagents/sandbox/srt';

const environment = new HostSandboxEnvironment({
  namespace: 'my-app',
  root: '/srv/chats', // one filesystem shared by every worker host
  sandbox: srt((chat) => ({ allowedDomains: ['registry.npmjs.org'] })),
});
await using sandbox = await environment.open({ chatId, userId });
sandbox.defaultWorkingDirectory; // <root>/<chat sandbox name>
```

- A chat's sandbox is its folder under `root`; its files are all of its state.
  `delete` removes it. There is no `stop`: nothing runs between commands, and
  the processes a command starts end with it.
- Commands may write only the chat's folder and a temporary folder beside it,
  their `TMPDIR`, unless the policy adds paths. Both sandboxers take a function
  that gives each sandbox its policy, with the chat it opens, or `undefined`
  for a one-off. A command sees none of your process's variables.
- The sandbox's file calls run in your process, outside the confinement, so
  they keep to the paths a command reaches, after resolving symbolic links,
  and reject with `HostSandboxError` outside them. Under `srt()` they keep to
  a part of SRT's rules: an allow pattern opens nothing, every deny pattern
  denies, and SRT's protected files (`.bashrc`, `.git/hooks`, …) are refused in
  every writable folder.
- `srt()` initializes SRT for the whole process, with no domain and no path of
  its own, when its first sandbox opens, and resets it when the last one
  closes, so your process can exit (SRT's Linux network bridges keep it alive
  until a reset). It refuses to run a command once another part of the
  process configures SRT differently. On macOS, `mktemp` needs a template in
  `$TMPDIR` under it: without one it writes to the user's temporary folder,
  which SRT denies.
- `open` and `createHostSandbox` prove the host with a real command and
  reject with `HostSandboxNotAvailableError`, whose `sandbox` names the
  sandboxer, where it cannot run one. Neither can on Linux without bubblewrap
  or without user namespaces, as in a default-security Docker container or on
  Ubuntu 24.04 without an AppArmor profile that allows them.

### File-change tracking

`withStraceFileChanges()` decorates a real sandbox backend so each command,
spawn, file write, or file delete reports the mutations it caused as a `FileChange[]`
(`{ op: 'write' | 'delete' | 'rename'; path; from?; timestamp }`).
Consume changes via the `onFileChanges` callback (fires per command, spawn, file
write, or `deleteFile` that removed a file). Bash tool calls also receive
`tool-result.output.meta.fileChanges` as hidden host-only metadata.

Scope which paths are reported with `include` glob patterns (required — a path
must match at least one); drop noise such as uploaded skills with optional
`exclude` patterns. Both match absolute paths via Node's `path.matchesGlob`.
`createBashTool()` creates its working directory and uploads its files through the
decorator, so a callback that must not see that setup excludes those paths.

```ts
const backend = await createDockerSandbox({ image: 'my-image-with-strace' });
const tracked = await withStraceFileChanges(backend, {
  include: ['/workspace/**', '/workspace'],
  onFileChanges: (changes) => {
    for (const c of changes) console.log(`${c.op} ${c.path}`);
  },
});
const sandbox = await createBashTool({
  sandbox: tracked,
  workingDirectory: '/workspace',
});
```

Tracking uses `strace` (per `run` and per `spawn`) when you compose
the `withStraceFileChanges()` decorator. The decorator itself does **no**
self-test — it trusts that strace tracing works in the sandbox, because "strace
works here" is an invariant of the (image + host kernel + seccomp/caps) that is
constant for the container's lifetime. Re-proving it per composition would re-pay
several host→container round-trips on every tool call for no new information.

Verifying the invariant is the consumer's **once-per-container** responsibility.
Run the probe once inside the sandbox at startup (e.g. a daemon boot gate) via
the lean leaf entry:

```ts
import { selfTestStrace } from '@deepagents/sandbox/strace';

// Throws StraceUnavailableError (reason: 'strace-missing' | 'ptrace-blocked' |
// 'trace-unparseable') with no silent fallback.
await selfTestStrace();
```

The `@deepagents/sandbox/strace` subpath is a small Node-runtime leaf
(probe + parser + `StraceUnavailableError`) with no agent/context-framework
imports, so a minimal daemon or bundled probe can import it without pulling the
whole framework. If the host process owns only a remote `DisposableSandbox`,
bundle this leaf entry with a tiny driver, write it into the sandbox, and run it
there with `node`.
Import `StraceUnavailableError` from this same subpath when catching the probe's
error.

The backend must satisfy, on any non-virtual backend (Docker, Apple Container,
Daytona, e2b, ...):

1. `strace` installed in the image — `apk add strace` (Alpine) /
   `apt-get install -y strace` (Debian), or `installers: [pkg(['strace'])]` for
   `createDockerSandbox`;
2. `ptrace` permitted by the runtime — the default on Docker, Apple Container,
   and Daytona;
3. a **native-architecture** sandbox — amd64-under-Rosetta on Apple silicon
   garbles the trace, so build the image for the host arch.

The **in-process virtual sandbox cannot host strace** (no real processes/ptrace),
so it is unsupported by `withStraceFileChanges()` — `selfTestStrace` hard-fails
against it. Use a container/VM backend.

Ops are intentionally coarse: strace cannot distinguish a new file from an
overwrite within one command (both are `O_CREAT|O_TRUNC`), so both report
`write`; `delete` and `rename` are exact. A file written then deleted within the
same command is treated as transient and omitted.

## What a call does underneath

| Call                                      | Underneath                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createBashTool({ sandbox })`             | `@ai-sdk/tool-bash` validates the options and writes the description; our `execute` runs the command with the before and after hooks, cuts output at `maxOutputLength`, writes tee files and merges `meta`; then `withHostOnlyToolMetadata` wraps the tools                                                                                          |
| `new DockerSandboxEnvironment(options)`   | no I/O                                                                                                                                                                                                                                                                                                                                               |
| `environment.open(chat)`                  | connects one shared engine client (`@zukhruf/docker`; `DOCKER_HOST`, a Docker context or `ssh://`), names the container from the namespace and chat id, then attaches, starts or creates it, and runs `readiness`. A chat container takes no installers: a second process could attach before they finish, so what a chat needs belongs in its image |
| `environment.resume(chat)`                | as `open`, but `docker start` or `docker unpause` of the chat's container only, never `docker create`; no container rejects with `SandboxNotFoundError` and releases the engine client                                                                                                                                                               |
| `chatSandbox.close()`                     | releases this process's hold on the engine client; the container keeps running                                                                                                                                                                                                                                                                       |
| `environment.stop(chat)` / `delete(chat)` | `docker stop` / `docker rm -f`                                                                                                                                                                                                                                                                                                                       |
| `environment.files(chat)`                 | the chat's container as it is, through the Engine API's archive requests (`GET`/`PUT`/`HEAD /containers/{id}/archive`, as `docker cp`); no container rejects with `SandboxNotFoundError`; no `readiness`                                                                                                                                             |
| `environment.create(chat)`                | `docker create` and no `docker start` when the chat has no container; an existing one stays as it is                                                                                                                                                                                                                                                 |
| `createVirtualSandbox()`                  | a just-bash shell over an in-memory file system, through `@ai-sdk/sandbox-just-bash`                                                                                                                                                                                                                                                                 |
| `agent({ sandbox })` (in context)         | gives the model `sandbox.tools`, passes `sandbox.sandbox` to the AI SDK as `experimental_sandbox`, and wraps every tool with `withHostOnlyToolMetadata`                                                                                                                                                                                              |

## Errors

| Error                                                                                                                                                  | When                                                                                 | What the caller does                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------ |
| `SandboxNotFoundError`                                                                                                                                 | the sandbox behind a handle was deleted, or `resume` found none                      | close the handle and open the chat again   |
| `SandboxNotRunningError`                                                                                                                               | a `files` call reached a path only a command reaches, while the sandbox does not run | open the chat to reach the path            |
| `SandboxTemplateNotFoundError`                                                                                                                         | `open` or `create` of a `withTemplate` environment found no template under its name  | build the template again                   |
| `BashException`                                                                                                                                        | a tool-level failure the model should see                                            | nothing: the tool returns it as the result |
| `InstallError`, `PackageInstallError`, `MissingRuntimeError`                                                                                           | an installer failed at creation                                                      | fix the image or the installer list        |
| `DockerSandboxError` and subclasses (`DockerNotAvailableError`, `ContainerCreationError`, `Volume*Error`, `DockerfileBuildError`, `ComposeStartError`) | Docker is missing or refused a step                                                  | per class                                  |
| `AppleContainerSandboxError` and subclasses                                                                                                            | as Docker, for Apple `container`                                                     | per class                                  |
| `MicrosandboxSandboxError`, `MicrosandboxNotAvailableError`, `MicrosandboxCreationError`                                                               | as Docker, for microsandbox                                                          | per class                                  |
| `SuppressedError`: `suppressed` is the start's error, such as `MicrosandboxCreationError`, and `error` is the cleanup's                                | a one-off failed to start, or its `readiness` failed, and its cleanup failed too     | act on `suppressed`; it can still run      |
| `DaytonaSandboxError`, `DaytonaCreationError`                                                                                                          | the Daytona API refused                                                              | per class                                  |
| `HostSandboxError`, `HostSandboxNotAvailableError`                                                                                                     | the sandboxer is missing or a path leaves the chat folder                            | per class                                  |
| `StraceUnavailableError`                                                                                                                               | strace cannot trace in this sandbox                                                  | run without file changes                   |

## The same concepts in other systems

| Here                                                           | AI SDK                                                                                                                                                                       | Others                                                                                                                                |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `SandboxSession`                                               | `Experimental_SandboxSession` (`@ai-sdk/provider-utils`)                                                                                                                     | eve `SandboxSession`; TanStack `SandboxHandle`                                                                                        |
| `SandboxEnvironment.open` (attach, start or create)            | harness create options (`HarnessV1SandboxSessionCreateOptions`): create never resumes                                                                                        | containerd Sandbox API and Kubernetes CRI `RunPodSandbox` create                                                                      |
| `SandboxEnvironment.resume` (attach or start, never create)    | harness resume options (`HarnessV1SandboxSessionResumeOptions`): resume never creates; the providers' `resume…SandboxSession`, such as `resumeJustBashNetworkSandboxSession` | eve provider `resume`; Vercel Sandbox `Sandbox.get({ resume })`; E2B `Sandbox.connect`                                                |
| `stop` / `delete`                                              | harness `stop` / `destroy`                                                                                                                                                   | `docker stop` / `docker rm`                                                                                                           |
| `SandboxFilesEnvironment.files` (files without running)        | none                                                                                                                                                                         | `docker cp` on a stopped container; Modal Volumes outside a sandbox; microsandbox `Volume.fs()`                                       |
| `SandboxFilesEnvironment.create` (create, never start)         | none: the harness creates only by starting a session                                                                                                                         |
| `SandboxTemplateEnvironment` (`buildTemplate`, `withTemplate`) | none                                                                                                                                                                         | eve provider `prepare` (its Docker provider commits a build container); E2B templates; Daytona snapshots; Modal `snapshot_filesystem` |
| backends                                                       | `@ai-sdk/sandbox-vercel`, `@ai-sdk/sandbox-just-bash`                                                                                                                        | eve providers; `@tanstack/ai-sandbox-docker`; E2B; Daytona                                                                            |
| `createBashTool`                                               | `@ai-sdk/tool-bash` (we compose it)                                                                                                                                          |                                                                                                                                       |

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

`@deepagents/context` keeps no re-export. A consumer repo moves when it upgrades past 7.110.0, the first release with this package; dynamic-subagents did so in its 16a5fa7.
