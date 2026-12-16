# Providers: glossary

> Design ruled on 2026-12-16 (#8732). The code still lives in `@deepagents/agent` (`packages/agent/src/providers`) until the move lands.

- **Subscription provider**: an AI SDK provider that calls a model with a person's subscription login instead of an API key: Claude Pro/Max (`claude`, `createClaude`) or ChatGPT through Codex (`codex`, `createCodex`).
- **Local login**: the login of the Claude Code or Codex CLI on this machine, read on each request from its config folder or the OS keyring.
- **Accounts** (`createClaudeAccounts`, `createCodexAccounts`): subscriptions owned by the application, one per owner: sign-in, refresh, and models per owner. Every instance on one database shares them; one host refreshes an owner at a time.
- **Owner**: whoever an account belongs to in the host (a user id); the package never interprets it.
- **Account store** (`PostgresAccountStore`): holds each owner's tokens and pending sign-ins, with a lease per owner so one host refreshes at a time.
- **Connection state** (`ClaudeConnectionState`, `CodexConnectionState`): `unauthenticated`, `pending` (an authorization URL for Claude, a device code for Codex), `connected`, or `error`.
- **Clock** (`Pick<WallClock, 'Date'>` of `@zukhruf/async`): what reads the wall time, `{ Date: { now() } }`: `globalThis` in a host, a fake clock in a test (ADR 0002).
