# Providers: glossary

> Design ruled on 2026-12-16 (#8732). The code lives in this package.

- **Subscription provider**: an AI SDK provider that calls a model with a person's subscription login instead of an API key: Claude Pro/Max (`claude`, `createClaude`) or ChatGPT through Codex (`codex`, `createCodex`).
- **Claude Code provider** (`claudeCode`, `createClaudeCode`): a subscription provider that calls no API itself. An unmodified Claude Code on this machine sends each request, on its own plan login or through the pool that its `ANTHROPIC_BASE_URL` names (ADR 0005).
- **Session** (of the Claude Code provider): one Claude Code process. All requests that are open at the same time share it, and it ends when none is left.
- **Mod** (`claude-code-mod/`): the Claude Code plugin that the session loads. It takes each request over a socket, asks it with `$.model.complete`, and gives the reply back.
- **Plan login**: a claude.ai login with a subscription. A session that spends an API key, another token or a cloud route is refused, and so are custom headers that hold a credential.
- **Plan limit** (`onLimit`, `ClaudeCodeLimitState`): the refusal of requests until the usage window of the plan has room. The Claude Code provider waits it out for one session window, 5 hours and 15 minutes.
- **Local login**: the login of the Claude Code or Codex CLI on this machine, read on each request from its config folder or the OS keyring.
- **Accounts** (`createClaudeAccounts`, `createCodexAccounts`): subscriptions owned by the application, one per owner: sign-in, refresh, and models per owner. Every instance on one database shares them; one host refreshes an owner at a time.
- **Owner**: whoever an account belongs to in the host (a user id); the package never interprets it.
- **Account store** (`AccountStore`): holds each owner's tokens and pending sign-ins in the host's Postgres database, with a lease per owner so one host refreshes at a time (ADR 0004).
- **Connection state** (`ClaudeConnectionState`, `CodexConnectionState`): `unauthenticated`, `pending` (an authorization URL for Claude, a device code for Codex), `connected`, or `error`.
- **Clock** (`Pick<WallClock, 'Date'>` of `@zukhruf/async`): what reads the wall time, `{ Date: { now() } }`: `globalThis` in a host, a fake clock in a test (ADR 0002).
