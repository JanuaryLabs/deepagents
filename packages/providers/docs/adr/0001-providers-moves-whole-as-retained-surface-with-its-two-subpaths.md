# Providers moves whole as retained surface, with its two subpaths

Status: accepted by Ezz on 2026-12-16 in the paper review (#8732).

## Context

`packages/agent/src/providers` holds the Claude and Codex subscription providers, their per-owner accounts and `PostgresAccountStore`, published as `@deepagents/agent/providers/claude` and `/providers/codex`. They are about calling a model with a subscription login, not about running turns: no engine source imports them (grep of `packages/agent/src`, 2026-12-16), and they import one engine file, `clock.ts` (cut 4 of sessions ADR 0001).

In the 2026-12-08 dead-code review the owner kept the subscription accounts and the Claude provider though no caller used them: their intended consumer is Limerence (#7546). They are retained surface, so a reachability count does not decide their scope.

One engine test drives a Codex model through `AgentRuntime`: `codex.integration.test.ts`, "Zukhruf executes a host tool and persists history across queued turns" (line 666). The other provider tests use only the providers.

## Decision

- Everything under `packages/agent/src/providers` moves to `@deepagents/providers`, with its READMEs and the Claude recipes. Nothing is dropped and nothing is split off.
- The subpaths stay as they are: `@deepagents/providers/claude` and `@deepagents/providers/codex`, with today's exports. No root export: today there is none, and the only shared name, `PostgresAccountStore`, is already on both.
- The engine test at line 666 stays in `packages/agent` and imports `@deepagents/providers/codex`; the engine takes `@deepagents/providers` as a devDependency. The rest of the provider tests move. This follows sandbox ADR 0006, where tests that drive `agent()` with a sandbox stayed in context.
- It is the first move (step 1 of #8732): a leaf with one cut.

## Alternatives

- One package per provider (`@deepagents/claude`, `@deepagents/codex`): they share `PostgresAccountStore`, `account-tokens.ts` and `request-signal.ts`; two packages would copy or extract them. The AI SDK splits by vendor because each vendor is an API; here both are one concept, a subscription login.
- Delete the caller-less parts: the owner ruled to keep them (2026-12-08).

## Consequences

- `@deepagents/agent` loses `@opencoredev/loginwithchatgpt-core`, `@napi-rs/keyring`, `@iarna/toml`, `atomically` and `@ai-sdk/anthropic` from its dependencies, if no engine file still uses them (checked in the move commit).
- `demo/zukhruf-schedules/agent.ts` and three `apps/docs` pages switch imports in the move commit.
