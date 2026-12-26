# Codex model provider

```ts
import { codex } from '@deepagents/providers/codex';

const model = codex('gpt-5.5');
```

Use `model` in a Zukhruf `defineAgent({ ...declaration, model })`, or with AI SDK
`streamText` and `generateText`. Both `codex` and the exported `createCodex()`
factory expose a callable AI SDK `ProviderV4`, returning `LanguageModelV4` models.
Importing the singleton does not read
credentials or make network requests.
Available model IDs depend on the signed-in account; `gpt-5.5` was verified during
implementation. The provider forwards model selection without maintaining a catalog.

The standard provider API works too:

```ts
import { createProviderRegistry } from 'ai';

import { codex } from '@deepagents/providers/codex';

const model = codex.languageModel('gpt-5.5');
const registry = createProviderRegistry({ codex });
const registeredModel = registry.languageModel('codex:gpt-5.5');
```

Both entry points apply the same middleware. Unsupported modalities, including
embeddings and image generation, throw AI SDK's `NoSuchModelError` locally.

Zukhruf keeps ownership of tools, conversation history, reminders, mailbox, and
scheduling. This provider calls the ChatGPT-backed Codex model endpoint; it does
not start a Codex agent or create a native Codex conversation.

## Existing login

Run `codex login` with ChatGPT on the same machine and OS user as the Node.js
application. Credentials are resolved lazily on each model request from
`CODEX_HOME`, or `~/.codex` when unset. The provider follows the top-level
`cli_auth_credentials_store` setting in that home's `config.toml`:

- `file` (default): read and refresh `auth.json`.
- `keyring`: use Codex's `Codex Auth` entry in the OS credential store.
- `auto`: use that keyring entry when present, otherwise `auth.json`.
- `ephemeral`: fail with instructions to use a persistent login.

An unreadable or locked keyring fails instead of silently selecting another
account. Native keyring bindings load only for `keyring` and `auto`. Missing,
malformed, or API-key credentials produce an actionable login error;
`OPENAI_API_KEY` is not used by this provider.

Expired access tokens are refreshed and saved back to the selected native store,
preserving additional credential fields. File writes are atomic with mode `0600`.
Provider processes coordinate refresh through a lock in the Codex home and reread
credentials before saving, so a completed login change is detected. Codex CLI
does not share this lock: simultaneous CLI/provider refresh can still race
(backlog #1812).

Cancellation reaches the model request and the wait for another request's
refresh. A refresh that has started ignores it and saves its tokens, so an abort
does not drop a rotated token. What the caller sees when it aborts during its own
refresh depends on the call:

- `generateText` rejects once the refresh has ended and its tokens are saved.
- `streamText` ends its stream at once with an `abort` part. The refresh goes on
  in the background, and nothing awaits it.

A refresh has 30 seconds to get its answer. Do not force an exit, such as with
`process.exit()`, within the 30 seconds after an abort: the file or keyring can
still hold the old refresh token. A rotated token is still lost when the
30-second limit passes after the server rotated it, when the save fails, when the
server's answer lacks a field the provider needs, when the process ends during
the refresh, or when the native CLI races the refresh.

A local login that gives no usable token rejects with `CodexAuthError`, the
class of the application-owned accounts. Branch on its `code`:

| `code`                  | When                                                                                                      | What to do                                                      |
| ----------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `not-connected`         | no login, one the provider cannot use, `ephemeral` mode, or a `cli_auth_credentials_store` it cannot read | run `codex login`, or correct `config.toml` as the message says |
| `refresh-token-invalid` | OpenAI answered the refresh with a top-level `error` such as `invalid_grant`                              | run `codex login`                                               |
| `refresh-failed`        | any other refresh failure, or a login that changed during each of three refreshes                         | try the request again; if it fails again, run `codex login`     |

An aborted request rejects with its abort instead. A file or keyring that
cannot be read or written, other than a missing one, rejects with its own error,
and so does the lock folder.

## Model behavior

Requests use stateless Responses streaming. The provider forces `store: false`
before encoding history, preserving prior tool calls and encrypted reasoning.
`generateText` aggregates that same stream. Standard tools execute in the calling
application. OpenAI model settings use `providerOptions.openai`, for example
`{ reasoningEffort: 'low' }`. The Codex transport removes unsupported output-token
limits; do not rely on `maxOutputTokens` to cap a response.

When managing history directly with AI SDK, append `result.responseMessages`
to retain every tool step. Zukhruf persists and restores its own history.

The [Claude provider](../claude/README.md) follows the same AI SDK protocol with
its own native login transport.

## Application-owned accounts

```ts
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';

import { AccountStore, createCodexAccounts } from '@deepagents/providers/codex';

// `pool` is the host's pg Pool.
const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
  schema: 'public',
});
const store = new AccountStore(database, { clock: globalThis });
const accounts = createCodexAccounts({
  store,
  onChange: (owner, state) => notify(owner, state),
});

const pending = await accounts.connect(userId);
if (pending.status !== 'pending') {
  throw new Error('ChatGPT account is not awaiting sign-in');
}
// Show pending.userCode and open pending.verificationUrl; completion arrives
// through onChange as `connected` (or `error`).

const model = accounts.provider(userId)('gpt-5.5');
const modelIds = await accounts.listModels(userId);
```

Each owner connects a ChatGPT account through device sign-in; the Codex CLI is
not involved. `connect` resolves with the pending code and polls in the
background until the code expires (15 minutes), the owner authorizes, or
`cancel`/`disconnect` abandons it. The poll runs in the process that called
`connect`; every other instance sees the sign-in as `pending`, and a cancel or
disconnect there makes its save fail. The store, states, cross-host locking,
refresh, and 401 behavior match the [Claude accounts](../claude/README.md#application-owned-accounts);
`connected.user` comes from the id token (`accountId`, `email`, `plan`). Failures
throw `CodexAuthError` with a `code`, including `missing-account-id`.

## Adding another provider

The pattern is adapter composition with AI SDK middleware. The protocol is
AI SDK's `ProviderV4` / `LanguageModelV4`; there is no separate harness protocol.

1. Configure the vendor's native AI SDK provider with its own credential-aware
   fetch transport. Let that provider encode requests and parse responses.
2. Pass its language-model factory and any `LanguageModelMiddleware` to the
   private `createLanguageModelProvider` helper (use `[]` if none is needed).
   It composes AI SDK's `customProvider` and `wrapProvider`, then adds callable
   syntax. Export the factory and its default singleton from the new subpath.
3. Verify public calls through `generateText`, `streamText`, the provider registry,
   and Zukhruf's tool/history flow, alongside that provider's login behavior.

Claude uses `createAnthropic`; its credential store and refresh behavior live in
its adapter. Codex's forced `store: false` (`overrideSettingsMiddleware` of
`@zukhruf/model-middleware`) and its stream-to-generate conversion
(`generateFromStreamMiddleware` of the same package) remain
Codex-specific. AI SDK's
`defaultSettingsMiddleware` allows caller overrides, so it cannot enforce the
Codex storage requirement. `simulateStreamingMiddleware` converts generation to
streaming, the opposite of what Codex's stream-only endpoint needs.
