# The Claude Code provider starts Claude Code, and its mod ships beside dist

Status: Ezz decided the move into this package on 2026-12-30 (agent-backlog #12039). The rest is the design of that move.

## Context

The judges of agent-backlog's evaluations send many small structured requests on a Claude plan. `ClaudePlan`, a class of that repo, sent them through a Claude Code session, and semantic-layer needs the same.

`./claude` cannot send them. It calls `api.anthropic.com` itself with one login, and the README of this package ruled out starting Claude Code. On 2026-12-24 a plan login got 429 on a bare `/v1/messages` and 403 on `/v1/messages/batches` (agent-backlog #10141).

`ai-sdk-provider-claude-code` 4.7.0 is maintained and starts Claude Code, but it starts one agent query for each call and ignores the cap on output tokens.

## Decision

- `@deepagents/providers/claude-code` is a provider of its own. An unmodified Claude Code sends every request. The provider sends nothing to Anthropic and imitates no client. `./claude` does not change and starts no Claude Code.
- Claude Code loads a mod, `claude-code-mod/`, that takes each request over a private socket and asks it with `$.model.complete`: one completion, with the schema, the cap and the effort of the caller, and no agent turn.
- One session serves all requests that are open at the same time, and ends when none is left. So the provider needs no disposal, as its siblings need none, and the ready `claudeCode` recovers from a session that failed. A request that waits for the plan limit keeps its session, and moves to the open one when its own ends. In agent-backlog the session stayed until its disposal, and one that had ended refused every later request.
- The session must prove that it spends a plan login before it gets a request. `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and the cloud switches of Claude Code 2.1.358 are removed from its environment: `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_MANTLE`, `CLAUDE_CODE_USE_ANTHROPIC_AWS`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD` and `CLAUDE_CODE_USE_FOUNDRY`. Every other credential, such as `CLAUDE_CODE_OAUTH_TOKEN`, is left for the proof to refuse. The proof names no header, so an `ANTHROPIC_CUSTOM_HEADERS` with an `authorization` or `x-api-key` header is refused before the start. `ANTHROPIC_BASE_URL` stays, because a pool of logins is chosen there.
- A setting that `$.model.complete` cannot apply is refused, never dropped.
- The provider does not print. `onLimit` tells the host about a long wait, as `onChange` of the accounts tells about a state. A failure that no request waits for, of the cleanup or of `onLimit`, is a process warning with a code, as in the `@zukhruf` packages. An unhandled rejection would end the host.
- The mod is not a part of the bundle: Claude Code loads a folder. `files` of `package.json` names its manifest and its hooks, so npm ships neither its tests nor the types that Claude Code writes there. The built code finds it from `import.meta.resolve('@deepagents/providers/package.json')`. With code splitting (ADR 0003) a path relative to the file changes when the code moves to a shared chunk, and the name of the package does not.

## Alternatives

- An option of `./claude`: the two share no transport, no login code and no errors, and `./claude` would take settings that this route refuses.
- `ai-sdk-provider-claude-code`: see above.
- Copy the mod into `dist/` with `assets` of the build: the mod is an Nx project of its own, so a change of it would not change the inputs of the build, and `dist/` would keep the old one.

## Consequences

- A host needs the `claude` program, signed in. Requests that follow one another start one session each.
- A bundler that puts this package into one file loses the mod. A host that bundles keeps the package external.
- `generate`, `lint`, `typecheck` and `test` of the mod, and `lint` of this package, need the `claude` CLI. The build and the release need neither.
