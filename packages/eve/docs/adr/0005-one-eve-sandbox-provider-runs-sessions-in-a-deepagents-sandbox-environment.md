# One eve sandbox provider runs sessions in a @deepagents/sandbox environment

Status: accepted by Ezz on 2026-12-16 (#8794 step 0 paper review: all ten ADRs approved).

Update 2026-12-16 (#8799 step 2): built as decided, with these changes from the real eve 1.16.0 contract. The saved state is `{ chatId, userId }`, because eve calls `resume` with no auth and `SandboxEnvironment.resume` needs the owner. `resume` calls `environment.resume(chat)` (sandbox ADR 0007, #8798), which closed the gap below. `removePath` is one `rm` run for a file or a directory, as eve's own Docker provider does. `spawn` sets eve's `SANDBOX_AGENT_ENV` under the call's `env`. `SandboxSession` comes from `eve/sandbox`. `prepare` throws for an agent that is not empty, until R6 is proven. `VirtualSandboxEnvironment` cannot be passed, because it has no `stop`. A session with no initiator is refused (R5 is still open).

Update 2026-12-17 (#8948, R6 done): `prepare` builds templates by committing a build sandbox, not with `ContainerEngine.buildImage` from `ctx.resourcesDirectory()` as the Decision below planned. An image build takes only files, so it cannot run the authored `prepare`, a callback over a live session, and eve's contract says to call `ctx.populate()` on the build instance before capturing it (`provider.d.ts:131`), as its own Docker provider does with `docker commit`. `prepare` returns `null` when `ctx.isEmpty`; otherwise it calls `@deepagents/sandbox`'s `SandboxTemplateEnvironment.buildTemplate({ key: ctx.templateKey({ provider: 'deepagents', version: 1 }), prepare })` once per distinct environment, whose `prepare` runs `ctx.populate` over a connection to the build sandbox, and returns `{ templates }`, each profile's template by name (`''` for the one environment). `start` opens the chat on `environment.withTemplate(template)`, and maps the package's `SandboxTemplateNotFoundError` to eve's `SandboxTemplateNotProvisionedError`; `resume` is unchanged, as a chat's sandbox is named by the namespace and the chat id, not by its template. An environment that is no `SandboxTemplateEnvironment` still serves an agent with no files; for one that needs a template, `prepare` throws `SandboxTemplateUnsupportedError` naming its class. Docker is the only backend with templates; Apple `container` and microsandbox wait for theirs.

## Context

eve's built-in Docker provider keeps each sandbox on the daemon of the host that made it, so a replica on another host starts a fresh sandbox without the earlier files, or fails with `SandboxTemplateNotProvisionedError` (`self-hosted-operations.md:33`). eve's answer for replicas on several hosts is a provider every replica can reach, through `defineSandboxProvider` (`eve/sandbox/provider`).

`@deepagents/sandbox` already has the shape eve asks for: a `SandboxEnvironment` names one sandbox per chat from a namespace and the chat id, `open` creates it when absent and is safe under concurrent opens, `StoppableSandboxEnvironment.stop` keeps its files, `delete` removes it, `ChatSandbox.close` releases only the handle. Docker, Apple `container` and microsandbox implement `StoppableSandboxEnvironment`; the production stack runs Docker over SSH, which every replica reaches.

eve's provider contract (`dist/src/sandbox/provider.d.ts`, `provider-lifecycle.mdx`):

- `start(ctx, options, artifact)` is an idempotent upsert for `ctx.session.id`, across processes and deployments; the native name comes only from `ctx.session.id` and a provider-level namespace.
- `resume(ctx, artifact, state)` reconnects and never recreates; a gone sandbox throws `SandboxSessionGoneError`.
- `onSessionEnd(ctx, state, { reason })` deletes, is idempotent and succeeds when nothing exists; `reason` can grow in a minor release.
- `onSessionIdle` stops compute and keeps files. A provider that defines `close()` and runs remote compute must implement it, or eve never stops the sandbox (`provider-lifecycle.mdx:23,61`).
- The connection's `stop()` is required; `close()` is optional.

## Decision

- `DeepagentsSandbox`, the value of `defineSandboxProvider({ name: 'deepagents', environment })`, named like eve's own `DockerSandbox`. Its environment option is one `StoppableSandboxEnvironment`, so a backend that cannot stop and keep files cannot be passed.
- The chat id is `ctx.session.id`; for a subagent that shares its parent's sandbox it is the parent's id, as eve passes it. The state saved with the session is `{ chatId }`; `stateProtocolVersion` is raised when that shape changes.
- The lifecycle maps as the README's table says: `start` → `environment.open`; `resume` → attach without creating (below); `onSessionIdle` and `connection.stop` → `environment.stop`; `onSessionEnd` → `environment.delete` for every `reason`; `connection.close` → `ChatSandbox.close`; `workspaceRoot` → `defaultWorkingDirectory`.
- The file methods are glue, not one-to-one: eve's `writeFiles` (several files, parents created) writes each file through the AI SDK session's `writeBinaryFile`; eve's `removePath({ force, recursive })` uses `deleteFile` for a file and a `run` of `rm` for a directory.
- `prepare` returns no artifact when `ctx.isEmpty`. Otherwise it builds an image with `ContainerEngine.buildImage` from `ctx.resourcesDirectory()`; that route is unproven (Open R6).

## A gap in @deepagents/sandbox

`resume` must reconnect without creating, but `SandboxEnvironment.open` creates when absent, and a `ChatSandbox` from an earlier step was closed when that step ended (eve calls `close()` at each step's end). `@deepagents/sandbox` has no verb that attaches to an existing chat sandbox and rejects with `SandboxNotFoundError` when there is none. That is a package gap (Open S2), with precedent in eve's own contract and in `ChatSandbox.resume`, which already never creates. It is designed in `@deepagents/sandbox` and its ADRs before step 2, not worked around here.

`SandboxContext.userId` is required, but no backend reads it (grep of `packages/sandbox/src`), and eve's `ctx.session.auth.initiator` can be `null`. Which owner the provider passes is Open R5.

## Enforcement

Step 2's integration test over `@deepagents/sandbox/docker` on devbox's local engine: start, a file write, idle stop with a short `idleTimeoutMs` (the container stops), resume keeping the file, end deleting the container, a gone sandbox becoming a fresh one, and a second process resuming the same sandbox.

## Alternatives

- eve's `DockerSandbox`: one host's daemon, so replicas on several hosts lose files.
- One eve provider per backend (`DockerSandbox` over Docker, another over microsandbox): every backend already meets one interface, `StoppableSandboxEnvironment`; one provider over that interface follows "OOP over type-switch".
- No `close()`, so eve keeps connections between steps: server shutdown then stops every sandbox, and a resume on another process still needs the attach verb.

## Consequences

- A consumer picks its backend by the environment it passes; eve sees one provider.
- `idleTimeoutMs` replaces `sandbox-idle-stop.ts`, and eve's session-to-sandbox binding replaces `conversation-sandboxes.ts`.
