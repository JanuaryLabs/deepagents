# Sandbox: glossary

> Design ruled on 2026-12-10 (#7361). The code lives in this package (built 2026-12-10).

- **Sandbox session**: a place where commands run and files live, apart from the host. The AI SDK names the contract `Experimental_SandboxSession` (`run`, `spawn`, file reads and writes, `stat`, `listDirectory`, `deleteFile`). Our `SandboxSession` is that type, with `run` widened to return a `CommandResult`.
- **Command result** (`CommandResult`): what `run` returns: `stdout`, `stderr`, `exitCode`, the full lengths when output was cut (`stdoutLength`, `stderrLength`), and `meta`.
- **Host-only metadata** (`meta`): data on a command result that the host keeps and the model never sees, such as text2sql's `formattedSql` or strace's `fileChanges`. `withHostOnlyToolMetadata` removes it from model output (ADR 0005).
- **Backend**: one way to run a sandbox: Docker, Apple `container`, microsandbox (microVM), Daytona (remote), host (a confined process on this machine, with the MXC or SRT sandboxer) and virtual (just-bash, in memory). Each backend is its own subpath (ADR 0002).
- **Chat sandbox** (`ChatSandbox`): a live handle to one chat's sandbox. Other handles, in this process or another, reach the same sandbox. `close` releases this process's hold and never stops the sandbox.
- **Sandbox environment** (`SandboxEnvironment`): where the sandboxes of chats live: a backend's options and a namespace. `open(chat)` attaches, starts or creates the chat's sandbox; `resume(chat)` attaches or starts it and never creates it (ADR 0007); `delete(chat)` removes it. A **stoppable** environment also has `stop(chat)`, which keeps the files. A **files** environment (`SandboxFilesEnvironment`) also has `files(chat)`, which gives the chat's files (`SandboxFiles`: `readBinaryFile`, `writeBinaryFile`, `stat`) in any state and never starts the sandbox; when the chat has none, it creates one without starting it. A path only a command reaches rejects with `SandboxNotRunningError` while the sandbox does not run. Docker, host and virtual implement it.
- **Chat** (`SandboxContext`): `chatId`, which with the namespace names and finds the chat's sandbox, and `userId`, the user the chat belongs to, which the environment hands to its per-chat callbacks and never uses to find the sandbox.
- **Namespace**: the prefix an environment names its sandboxes with. The backend names each sandbox from the namespace and the chat id; the caller never names one.
- **Readiness**: a caller's hook that runs once per create, open or resume and gates its return. A sandbox that fails it is released.
- **Installer**: a declarative step that puts a tool into a container sandbox at creation: `pkg` (the OS package manager), `npm`, `pip`, `urlBinary`, `githubRelease`, `bin`.
- **Container engine** (`ContainerEngine`, `ChatContainerEngine`, `UnstartedChatContainerEngine`): the bridge that both container backends (Docker, Apple `container`) implement, so chat naming and exec-based file IO are written once. `UnstartedChatContainerEngine`, Docker's only, adds `createUnstartedChat`, which creates a chat's container without starting it.
- **Sandboxer** (`HostSandboxer`): what confines a host sandbox's commands: `mxc()` (Microsoft eXecution Containers) or `srt()` (Anthropic sandbox-runtime).
- **Bash toolkit** (`createBashTool`): the `bash`, `readFile` and `writeFile` tools an agent shows the model for one sandbox, with before and after hooks.
- **File changes** (strace): the files a command wrote, read from an strace trace of the command (`./strace`).
- **Subcommand group**: a just-bash command with subcommands (`sql run …`), with repair of the quoting mistakes models make (`./virtual`).
