# Claude model provider

```ts
import { claude } from '@deepagents/providers/claude';

const model = claude('claude-sonnet-4-6');
```

Use the model in Zukhruf's `defineAgent({ ...declaration, model })`, or with
AI SDK's `generateText` and `streamText`. `createClaude()` creates another
provider with the same configuration. Both are callable `ProviderV4` instances:
`claude.languageModel(modelId)` and `createProviderRegistry({ claude })` work too.
Importing the provider does not read credentials or make network requests.

Zukhruf owns tools, history, reminders, mailbox, and scheduling. The provider
uses `@ai-sdk/anthropic` to encode requests and parse JSON and streaming responses;
it does not start Claude Code or the Claude Agent SDK.

## Recipes

Each recipe includes a runnable program for one use case.

1. [Call Claude with your Claude Code login](./docs/recipes/call-claude-with-your-claude-code-login.md)
2. [Run on a server with a long-lived token](./docs/recipes/run-on-a-server-with-a-long-lived-token.md)
3. [Extract typed data from a page](./docs/recipes/extract-typed-data-from-a-page.md)
4. [Let each user connect their own Claude account](./docs/recipes/let-each-user-connect-their-own-claude-account.md)
5. [Handle a rejected token or a usage limit](./docs/recipes/handle-a-rejected-token-or-a-usage-limit.md)

## Existing login

The provider resolves credentials on each request. A nonempty
`CLAUDE_CODE_OAUTH_TOKEN` takes precedence over the stored Claude Code login.
By default, the provider reads `CLAUDE_CODE_OAUTH_TOKEN`,
`CLAUDE_SECURESTORAGE_CONFIG_DIR`, `CLAUDE_CONFIG_DIR`, and `USER` from
`process.env`. Pass `createClaude({ env })` to use another
environment. The supplied environment replaces `process.env` for these reads;
include any values you want to retain. Changes to its values apply to the next
request.

### Environment token

Run `claude setup-token` to obtain a long-lived token, then set
`CLAUDE_CODE_OAUTH_TOKEN` in the application's environment. No stored login is
required. The provider uses this token without reading the keychain or
credentials file, acquiring a refresh lock, or refreshing the token. A 401 fails
the request without falling back to the stored login. An empty value falls
through to the stored login.

### Stored Claude Code login

Run `claude auth login` as the same OS user as the application. When
`CLAUDE_CODE_OAUTH_TOKEN` is unset or empty, the provider reads credentials from
`CLAUDE_SECURESTORAGE_CONFIG_DIR`, else `CLAUDE_CONFIG_DIR`, or `~/.claude` when
both are unset or the chosen one is empty:

- macOS: read the native `Claude Code-credentials` keychain entry of account
  `USER`, or `claude-code-user` when that name has a character outside
  `[A-Za-z0-9._-]`. A nonempty config directory variable selects its native
  hash-suffixed entry. Only an absent entry falls back to `.credentials.json`;
  malformed or inaccessible entries fail.
- Linux and Windows: read `.credentials.json` in that config directory.

The stored login must contain Claude inference scopes. Tokens within one minute
of expiry are refreshed and persisted to the same store,
preserving other fields. File writes are atomic with mode `0600`. Concurrent
provider processes coordinate refresh through a lock and recheck the saved login
before writing. The native CLI does not share that lock, so a simultaneous
CLI/provider rotation can still race (backlog #1812).

Cancellation reaches the model request and the wait for another request's
refresh. A refresh that has started ignores it and saves its tokens, so an abort
does not drop a rotated token. What the caller sees when it aborts during its own
refresh depends on the call:

- `generateText` rejects once the refresh has ended and its tokens are saved.
- `streamText` ends its stream at once with an `abort` part. The refresh goes on
  in the background, and nothing awaits it.

A refresh has 30 seconds to get its answer. Do not force an exit, such as with
`process.exit()`, within the 30 seconds after an abort: the file or keychain can
still hold the old refresh token. A rotated token is still lost when the
30-second limit passes after the server rotated it, when the save fails, when the
server's answer lacks a field the provider needs, when the process ends during
the refresh, or when the native CLI races the refresh.

A stored login that gives no usable token rejects with `ClaudeAuthError`, the
class of the application-owned accounts. Branch on its `code`:

| `code`                   | When                                                                                                     | What to do              |
| ------------------------ | -------------------------------------------------------------------------------------------------------- | ----------------------- |
| `not-connected`          | no stored login, one the provider cannot use, or a refresh whose answer lacks the `user:inference` scope | run `claude auth login` |
| `refresh-token-invalid`  | Anthropic answered the refresh with 400 or 401                                                           | run `claude auth login` |
| `refresh-failed`         | another status, no answer, or a login that changed during each of three refreshes                        | try the request again   |
| `invalid-token-response` | the refresh answer is not JSON or lacks a field the provider needs                                       | try again later         |

An aborted request rejects with its abort instead. A file or keychain that
cannot be read or written, other than a missing one, rejects with its own error,
and so does the lock folder.

API-key environment variables and `ANTHROPIC_BASE_URL` do not redirect this
provider; requests go to Anthropic's Messages endpoint using the selected OAuth
token. For credentials your application owns, see
[Application-owned accounts](#application-owned-accounts).

## Application-owned accounts

```ts
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';

import {
  AccountStore,
  createClaudeAccounts,
} from '@deepagents/providers/claude';

// `pool` is the host's pg Pool.
const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
  schema: 'public',
});
const store = new AccountStore(database, { clock: globalThis });
const accounts = createClaudeAccounts({
  store,
  clock: globalThis,
  onChange: (owner, state) => notify(owner, state),
});

const pending = await accounts.connect(userId);
if (pending.status !== 'pending') {
  throw new Error('Claude account is not awaiting sign-in');
}
// Open pending.authorizationUrl; the user pastes the code Claude shows.
await accounts.complete(userId, pastedCode);

const model = accounts.provider(userId)('claude-sonnet-5-5');
const modelIds = await accounts.listModels(userId);
```

Each owner (for example, your application's user ID) connects a Claude Pro or Max account
through PKCE sign-in; neither Claude Code nor a local login is involved.
The host builds one `PostgresDatabase` of `@zukhruf/database` over its `pg` Pool,
which the store borrows and never ends. The constructor runs no query. Before its
first statement the store makes the account tables in the database's `schema`,
keeping their rows, so the pool's role needs `CREATE` there. The lock store of
`@zukhruf/mutex` makes its own sequence in `schema` at the first lock, on the
`clock` that the store got. Call `await store.provision()` to make the tables
earlier, at deploy or at start. Over a database built with `migrate: false` the
store only checks them, and a verb rejects with `SchemaDriftError` of
`@zukhruf/schema-drift` when one is missing or stale; a process that may migrate
then has to have made the tables and taken one lock. A database whose account
tables still have a `fence` column moves at the first statement of this version,
so stop every instance of the older version first, because that version reads
`fence`. Delete the rows of `provider_account_sign_ins` before it: the move keeps
the pending sign-ins and starts every version at 0, so a sign-in that a
disconnect had already ended could still save. A user in the middle of a sign-in
starts again. One store serves both the Claude and the ChatGPT accounts. Values
that do not parse as tokens read as `unauthenticated`.

`state(owner)` and `onChange` report `unauthenticated`, `pending`
(`authorizationUrl`, `expiresAt`, an optional retry `message`), `connected`
(`user` from the token response or Anthropic's profile), or `error`. A sign-in
expires after ten minutes. Invalid input, a code from another sign-in, network
failures, HTTP 429, and server errors keep it `pending` with a retry message.
Other token endpoint rejections end sign-in with `error`. `cancel(owner)`
abandons a sign-in, and `disconnect(owner)` also clears the tokens.

Every instance on every host that reaches the database shares the accounts and
the pending sign-ins, so a sign-in started on one host can finish on another, and
`connect` on two hosts at once gives both the same sign-in. A refresh holds the
owner's Postgres advisory lock from its read to its write, so one host at a time
uses a rotating refresh token. The write of the user from Anthropic's profile
takes the same lock, or leaves the write to a later read while a refresh holds it. Each write is a compare-and-set on the account's row
version: it saves only while the row has the version that the writer read. A
refresh that finishes after a disconnect saves nothing, and a sign-in ends on
every host when its account changes after `connect` read it. `cancel` and
`disconnect` abort the owner's `connect` and `complete` calls that run in this
process and resolve after the last of them has reported; neither waits for a
refresh or for the lock.
Refresh ignores request cancellation, so an abort does not drop a rotated token.
Tokens are refreshed when expired or within one minute of expiry. A 401 forces
one refresh and retries the request; a rejected refresh token deletes the tokens and reports
`unauthenticated`. Failures throw `ClaudeAuthError` with a `code`; token
endpoint response bodies never appear in messages. `listModels` returns the
account's models from Anthropic's model list.

## Model behavior

Anthropic model options retain their standard `providerOptions.anthropic`
namespace. AI SDK's `defaultSettingsMiddleware` enables automatic ephemeral
prompt caching; explicit caller settings such as a one-hour TTL take precedence.
Native tool names and inputs pass through unchanged. Unsupported modalities fail
locally with AI SDK's `NoSuchModelError`.

For manually managed AI SDK history, append `result.responseMessages` to retain
all tool steps. Zukhruf persists that history itself.

Native subscription access uses a private compatibility protocol: the OAuth beta
header and a prepended Claude Agent SDK identity instruction. These are isolated
in `provider.ts`, shared by both credential sources; the application
instructions follow them. Without the identity instruction Anthropic answers
`429 rate_limit_error`. This is experimental,
not an official third-party subscription API, and server acceptance can change.
No tool-name, SSE, billing-body, or user-agent rewriting is needed by the
live-verified flow.

Verified on September 17, 2026 with `claude-sonnet-4-6` in an isolated copy of the
Zukhruf schedules demo, substituting only the model provider. A scheduled run
executed bash to calculate `23 * 19`, returned `437`, and recalled that result on
the next conversation turn using persisted history.

The implementation follows the shared [provider protocol](../codex/README.md#adding-another-provider).
