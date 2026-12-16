# @deepagents/providers

> **Design for review (#8732, 2026-12-16).** This folder holds the API on paper and nothing else. The code still lives in `@deepagents/agent` (`packages/agent/src/providers`), published as `@deepagents/agent/providers/claude` and `/providers/codex`. It moves only after the review (step 1 of #8732).

AI SDK providers that call Claude and ChatGPT models with a subscription login instead of an API key: the local Claude Code or Codex login of this machine, or per-owner accounts that the application signs in and refreshes, shared across hosts through Postgres.

## Scope

| Now (first release)                                                      | Later                                                       | Never                                                                          |
| ------------------------------------------------------------------------ | ----------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `./claude`: `claude`, `createClaude`, Claude accounts, `ClaudeAuthError` | Limerence as the first outside consumer of accounts (#7546) | Tools, history, the turn loop: the engine or the calling application owns them |
| `./codex`: `codex`, `createCodex`, Codex accounts, `CodexAuthError`      |                                                             | Any import of `@deepagents/agent`, in source or in tests (sessions ADR 0001)   |
| `PostgresAccountStore` on both subpaths                                  |                                                             | Starting the Claude Code CLI or the Claude Agent SDK                           |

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
import {
  PostgresAccountStore,
  createClaudeAccounts,
} from '@deepagents/providers/claude';

const accounts = createClaudeAccounts({
  store: new PostgresAccountStore({ pool }),
  clock: globalThis,
});
```

The recipes in `packages/agent/src/providers/claude/docs/recipes` and the two subpath READMEs move with the code.

## Imports

| Import                         | Exports                                                                                                                                                                                                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@deepagents/providers/claude` | `claude`, `createClaude`, `ClaudeOptions`, `createClaudeAccounts`, `ClaudeAccounts`, `ClaudeAccountsOptions`, `ClaudeConnectionState`, `ClaudeTokens`, `ClaudeUser`, `ClaudeAuthError`, `ClaudeAuthErrorCode`, `PostgresAccountStore`, `PostgresAccountStoreOptions` |
| `@deepagents/providers/codex`  | `codex`, `createCodex`, `createCodexAccounts`, `CodexAccounts`, `CodexAccountsOptions`, `CodexConnectionState`, `CodexAuthError`, `CodexAuthErrorCode`, `PostgresAccountStore`, `PostgresAccountStoreOptions`                                                        |

No root export (ADR 0001). 23 exports on two subpaths, 21 distinct names; `PostgresAccountStore` and its options are on both, as today. Every name and signature is today's (sessions ADR 0002), from `packages/agent/src/providers/{claude,codex}/index.ts`. Internal modules stay internal: `account-tokens.ts`, `language-model-provider.ts`, `request-signal.ts`, each provider's `provider.ts`, `oauth.ts`, `local-credentials.ts`, `generate-via-stream.ts`.

## Errors

| Error             | When                                                                                                                                          | What the caller does                               |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `ClaudeAuthError` | `code`: `not-connected`, `refresh-token-invalid`, `refresh-failed`, `invalid-token-response`, `access-token-invalid`, `models-request-failed` | sign the owner in again, or retry a failed refresh |
| `CodexAuthError`  | `code`: `not-connected`, `refresh-token-invalid`, `refresh-failed`, `missing-account-id`, `access-token-invalid`, `models-request-failed`     | sign the owner in again, or retry a failed refresh |

## Dependencies

- Runtime: `@deepagents/context` (`PostgresStoreDatabase` in `postgres-account-store.ts:7`), `ai`, `@ai-sdk/anthropic`, `@ai-sdk/openai`, `@ai-sdk/provider`, `@opencoredev/loginwithchatgpt-core`, `@napi-rs/keyring` (dynamic import), `@iarna/toml`, `atomically`, `zod`, `@zukhruf/mutex`, `@zukhruf/schema-drift`, `pg` as an optional peer.
- The direction rule: this package never imports `@deepagents/agent`. No engine source imports it either (grep of `packages/agent/src`, 2026-12-16): it is a leaf. The engine takes it as a devDependency for one test (ADR 0001).
- Build: `splitting: true`, so the two subpaths share one `PostgresAccountStore` class (ADR 0003).

## Decisions

| ADR                                                                                                                                                                                                                                                                                                                                                       | Decision                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| [0001](./docs/adr/0001-providers-moves-whole-as-retained-surface-with-its-two-subpaths.md)                                                                                                                                                                                                                                                                | moves whole as retained surface, with `./claude` and `./codex` and no root                                            |
| [0002](./docs/adr/0002-providers-declares-its-own-clock-as-a-strike-2-copy.md)                                                                                                                                                                                                                                                                            | its own `Clock` type, a strike-2 copy with a ledger ([copied-from-agent-clock.md](./docs/copied-from-agent-clock.md)) |
| [0003](./docs/adr/0003-the-two-subpaths-share-one-postgres-account-store-class-through-code-splitting.md)                                                                                                                                                                                                                                                 | the subpaths share one `PostgresAccountStore` class through esbuild code splitting                                    |
| sessions [0001](../sessions/docs/adr/0001-the-engine-stays-in-deepagents-agent-and-three-gap-packages-depend-away-from-it.md), [0002](../sessions/docs/adr/0002-the-move-renames-no-export-and-keeps-no-re-export-in-deepagents-agent.md), [0003](../sessions/docs/adr/0003-context-keeps-its-stream-module-and-a-lint-rule-bans-gap-packages-from-it.md) | the cross-package decisions                                                                                           |

## Open

| Question                                                                                                                                                                                                                                                                | The probe that settles it                                                                                                               | What each result decides                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Copy `Clock`, or type `ClaudeAccountsOptions.clock` as `Pick<WallClock, 'Date'>` from `@zukhruf/async`, which already declares `Date: { now(): number }` (`zukhruf packages/async/src/clock.ts`) and which `@deepagents/agent` already depends on. ADR 0002 lists both. | none beyond a typecheck: the two types are the same shape, so no caller changes. The owner rules on own-packages-first vs a local copy. | `@zukhruf/async`: no copy, no ledger, and the ledger file is deleted from this paper. A copy: ADR 0002 and the ledger stand. |

## The same concepts in other systems

| Here              | AI SDK                                                 | Others                                                         |
| ----------------- | ------------------------------------------------------ | -------------------------------------------------------------- |
| `claude`, `codex` | a `ProviderV4`, like `@ai-sdk/anthropic`'s `anthropic` | `@opencoredev/loginwithchatgpt-core` (we compose it for Codex) |
| accounts          | none: the AI SDK takes an API key                      | the Claude Code and Codex CLIs' own login flows                |

## Who uses what

| User                                                                          | Uses                                                                                                                                      |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `demo/zukhruf-schedules/agent.ts`                                             | `codex`                                                                                                                                   |
| `apps/docs` (`agent/providers.mdx`, `agent/index.mdx`, `agent/schedules.mdx`) | the docs pages                                                                                                                            |
| `@deepagents/agent`, one test                                                 | `codex`, `createCodex` in `codex.integration.test.ts` ("Zukhruf executes a host tool and persists history across queued turns", line 666) |
| Limerence                                                                     | intended consumer of accounts (#7546); no import today                                                                                    |
| Meddit and the other consumer repos                                           | none (grep, 2026-12-16)                                                                                                                   |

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
