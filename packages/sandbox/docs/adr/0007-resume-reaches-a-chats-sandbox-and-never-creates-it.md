# resume reaches a chat's sandbox and never creates it

Status: accepted by Ezz on 2026-12-16 (#8798).

## Context

`SandboxEnvironment` had `open`, which attaches to, starts or creates a chat's sandbox, and `delete`. A caller with no handle could not ask for the chat's sandbox only if it already exists. eve's provider contract needs exactly that: its `resume` reconnects to the sandbox it saved in state, never recreates it, and throws when the sandbox is gone. The research is in `docs/research/eve-migration-2026-12/sandbox-resume-design.md` at the repo root.

`ChatSandbox.resume()` already gives this contract for a handle the process holds. The AI SDK harness (`HarnessV1SandboxSessionResumeOptions`: resume never creates) and eve's provider `resume` use the same word for the same thing.

## Decision

- `SandboxEnvironment` gains `resume(chat: SandboxContext): Promise<ChatSandbox>`. It finds the chat's sandbox by the name `open` derives from the namespace and the chat id. It starts the sandbox when it is stopped and never creates one. When there is none, it rejects with `SandboxNotFoundError`. It runs `readiness` as `open` does. Any other failure, such as an engine outage, propagates unchanged.
- The verb goes on the base interface, not only on `StoppableSandboxEnvironment`, because every backend can find a chat's sandbox without creating it. On a backend that cannot stop, the starting step does nothing.
- Each backend reuses the lookup that `open` and `delete` already use. Inside each backend, `open` and `resume` build their handle through one private builder:
  - Docker and Apple `container` share `resumeChatContainer(engine, name)` in `container-sandbox.ts`. `openChat` is now `resumeChatContainer`, falling back to a create on `SandboxNotFoundError`. This is the third place that does find, then resume, else not found, so the code is extracted.
  - microsandbox uses `Sandbox.get(name)`, then `connectOrStart({ detached: true })`.
  - Daytona uses `findByName(name)`.
  - Host (MXC, SRT) reads the chat's `.id` file and resolves the real paths of its folders, and creates no folder.
  - Virtual looks the chat up in the environment's in-process map.
- `SandboxContext.userId` stays and is documented. It is the user the chat belongs to, and it is handed to the per-chat callbacks (`customCommands`, `volumes`, a sandboxer's `policy`). Meddit's SQL command sets its row-level-security user from it. It never names or finds the sandbox.

## Consequences

- An eve provider maps `resume` to `environment.resume` and `SandboxNotFoundError` to its own gone error. `start` keeps `open`.
- Daytona finds sandboxes through search, which lags a create by about 3 s. In that window `resume` rejects although the sandbox exists. Daytona's `get` takes only ids, so there is no other lookup by name. The class documents the window, as it already did for `delete`.
- Virtual sandboxes live only in the environment object that opened them. A `resume` from another environment or process always rejects.
- Every implementer of `SandboxEnvironment` gains the method. The test doubles in `@deepagents/agent` delegate it to the environment they wrap.
