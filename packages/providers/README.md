# @deepagents/providers

> **Design ruled on 2026-12-16 (#8732).** The code lives in this package (moved 2026-12-16, step 1 of #8732).

AI SDK providers that call Claude and ChatGPT models with a subscription login instead of an API key: the local Claude Code or Codex login of this machine, or per-owner accounts that the application signs in and refreshes, shared across hosts through Postgres.

## Scope

| Now (first release)                                                      | Later                                                       | Never                                                                          |
| ------------------------------------------------------------------------ | ----------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `./claude`: `claude`, `createClaude`, Claude accounts, `ClaudeAuthError` | Limerence as the first outside consumer of accounts (#7546) | Tools, history, the turn loop: the engine or the calling application owns them |
| `./codex`: `codex`, `createCodex`, Codex accounts, `CodexAuthError`      |                                                             | Any import of `@deepagents/agent`, in source or in tests (sessions ADR 0001)   |
| `AccountStore` on both subpaths                                          |                                                             | Starting the Claude Code CLI or the Claude Agent SDK                           |

## Call a model with the local login

```ts
import { generateText } from 'ai';

import { claude } from '@deepagents/providers/claude';

const { text } = await generateText({
  model: claude('claude-sonnet-4-6'),
  prompt: 'Hello',
});
```

Importing the provider reads no credentials and makes no request. Each request reads the login.

## Let each user connect their own account

```ts
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';

import {
  AccountStore,
  createClaudeAccounts,
} from '@deepagents/providers/claude';

// The host builds one database over its pg Pool, for every store in it.
const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
  schema: 'public',
});
const store = new AccountStore(database, { clock: globalThis });
const accounts = createClaudeAccounts({ store, clock: globalThis });
```

Recipes: [`src/claude/docs/recipes`](./src/claude/docs/recipes). Each subpath has its README: [`claude`](./src/claude/README.md), [`codex`](./src/codex/README.md).

## Imports

| Import                         | Exports                                                                                                                                                                                                                                              |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@deepagents/providers/claude` | `claude`, `createClaude`, `ClaudeOptions`, `createClaudeAccounts`, `ClaudeAccounts`, `ClaudeAccountsOptions`, `ClaudeConnectionState`, `ClaudeTokens`, `ClaudeUser`, `ClaudeAuthError`, `ClaudeAuthErrorCode`, `AccountStore`, `AccountStoreOptions` |
| `@deepagents/providers/codex`  | `codex`, `createCodex`, `createCodexAccounts`, `CodexAccounts`, `CodexAccountsOptions`, `CodexConnectionState`, `CodexAuthError`, `CodexAuthErrorCode`, `AccountStore`, `AccountStoreOptions`                                                        |

No root export (ADR 0001). 23 exports on two subpaths, 21 distinct names; `AccountStore` and its options are on both. Every other name is the one `@deepagents/agent` published (sessions ADR 0002), in `src/{claude,codex}/index.ts`, and so is every signature outside the store. The store was `PostgresAccountStore`, with a static `declaration`, `install` and `open`; it is now `new AccountStore(database, { clock })` with `provision()` (ADR 0004). In its verbs (#9373), `account()` resolves with `version` instead of `fence`, and `finishSignIn` is a method of the store instead of the lease that `exclusive()` gives, whose one `write(tokens, version)` replaces `write(tokens)` and `writeIfUnchanged(tokens, observed)`; `tryExclusive()` is new. Internal modules stay internal: `account-tokens.ts`, `language-model-provider.ts`, `request-signal.ts`, each provider's `provider.ts`, `oauth.ts`, `local-credentials.ts`.

## Errors

| Error             | When                                                                                                                                          | What the caller does                                                                                                                                             |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ClaudeAuthError` | `code`: `not-connected`, `refresh-token-invalid`, `refresh-failed`, `invalid-token-response`, `access-token-invalid`, `models-request-failed` | an account: sign the owner in again, or retry a failed refresh; the local login: run `claude auth login`, retry, or try again later, as the code says            |
| `CodexAuthError`  | `code`: `not-connected`, `refresh-token-invalid`, `refresh-failed`, `missing-account-id`, `access-token-invalid`, `models-request-failed`     | an account: sign the owner in again, or retry a failed refresh; the local login: run `codex login` (or correct config.toml), or retry and then run `codex login` |

## Dependencies

- Runtime: `ai`, `@ai-sdk/anthropic`, `@ai-sdk/openai`, `@ai-sdk/provider`, `@opencoredev/loginwithchatgpt-core`, `@zukhruf/keyring` (dynamic import), `@iarna/toml`, `atomically`, `zod`, `@zukhruf/async` (`WallClock` and `Clock`, the types of the clocks of the accounts and of the store; ADR 0002), `@zukhruf/database` (types only) and `@zukhruf/sql` (`account-store.ts`), `@zukhruf/model-middleware`, `@zukhruf/mutex`. No driver: the host builds the database over its own (ADR 0004).
- The direction rule: this package never imports `@deepagents/agent`. No engine source imports it either (grep of `packages/agent/src`, 2026-12-16): it is a leaf. The engine takes it as a devDependency for one test (ADR 0001).
- Build: `splitting: true`, so the two subpaths share one `AccountStore` class (ADR 0003).

## Decisions

| ADR                                                                                                                                                                                                                                                                                                                                                       | Decision                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| [0001](./docs/adr/0001-providers-moves-whole-as-retained-surface-with-its-two-subpaths.md)                                                                                                                                                                                                                                                                | moves whole as retained surface, with `./claude` and `./codex` and no root                                                                    |
| [0002](./docs/adr/0002-providers-takes-its-clock-from-zukhruf-async.md)                                                                                                                                                                                                                                                                                   | the accounts' clock is `Pick<WallClock, 'Date'>` from `@zukhruf/async`; no copy of the engine's `Clock`                                       |
| [0003](./docs/adr/0003-the-two-subpaths-share-one-postgres-account-store-class-through-code-splitting.md)                                                                                                                                                                                                                                                 | the subpaths share one store class (`AccountStore`, named `PostgresAccountStore` at that time) through esbuild code splitting                 |
| [0004](./docs/adr/0004-the-account-store-takes-a-database-that-the-host-built-and-the-clock-of-its-lock.md)                                                                                                                                                                                                                                               | the store is `new AccountStore(database, { clock })`: the host builds the database, and the store makes its tables before its first statement |
| sessions [0001](../sessions/docs/adr/0001-the-engine-stays-in-deepagents-agent-and-three-gap-packages-depend-away-from-it.md), [0002](../sessions/docs/adr/0002-the-move-renames-no-export-and-keeps-no-re-export-in-deepagents-agent.md), [0003](../sessions/docs/adr/0003-context-keeps-its-stream-module-and-a-lint-rule-bans-gap-packages-from-it.md) | the cross-package decisions                                                                                                                   |

## The same concepts in other systems

| Here              | AI SDK                                                 | Others                                                         |
| ----------------- | ------------------------------------------------------ | -------------------------------------------------------------- |
| `claude`, `codex` | a `ProviderV4`, like `@ai-sdk/anthropic`'s `anthropic` | `@opencoredev/loginwithchatgpt-core` (we compose it for Codex) |
| accounts          | none: the AI SDK takes an API key                      | the Claude Code and Codex CLIs' own login flows                |

## Who uses what

| User                                                                          | Uses                                                                                                                                  |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `demo/zukhruf-schedules/agent/lib/model.ts`                                   | `codex`                                                                                                                               |
| `apps/docs` (`agent/providers.mdx`, `agent/index.mdx`, `agent/schedules.mdx`) | the docs pages                                                                                                                        |
| `@deepagents/agent`, one test                                                 | `codex` in `src/runtime/codex-provider.integration.test.ts` ("Zukhruf executes a host tool and persists history across queued turns") |
| Limerence                                                                     | intended consumer of accounts (#7546); no import today                                                                                |
| Meddit and the other consumer repos                                           | none (grep, 2026-12-16)                                                                                                               |

## What changes for a caller

Before:

```ts
import { claude } from '@deepagents/agent/providers/claude';
import { codex } from '@deepagents/agent/providers/codex';
```

After:

```ts
import { claude } from '@deepagents/providers/claude';
import { codex } from '@deepagents/providers/codex';
```

`@deepagents/agent` drops both subpaths from its `exports` and keeps no re-export.
