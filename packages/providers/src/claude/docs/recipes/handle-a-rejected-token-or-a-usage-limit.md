# Recipe: Handle a rejected token or a usage limit

**Use case.** Explain a failed model call and the next step: sign in again for a rejected token, or wait for an account usage limit to reset. For other HTTP 429 responses, show the available rate-limit headers.

**What you need.** The AI SDK's `APICallError` for model request failures, including calls using an [environment token](../../README.md#environment-token) or a [stored login](../../README.md#stored-claude-code-login). Use the provider's `ClaudeAuthError` when a stored login or an [application-owned account](../../README.md#application-owned-accounts) gives no usable token. The accounts keep their tokens in a Postgres database through `AccountStore`; this program reads its address from `DATABASE_URL`.

## The steps

1. Call `generateText` with `maxRetries: 0` so the program controls retries.
2. Catch the error. If it is a `ClaudeAuthError`, read its `code`.
3. If it is an `APICallError` with `statusCode` 401, Anthropic rejected the token.
4. If `statusCode` is 429, read the response headers. If `anthropic-ratelimit-unified-status` is `rejected`, the account has reached a usage limit. `anthropic-ratelimit-unified-representative-claim` identifies the limit, and `anthropic-ratelimit-unified-reset` gives its reset time as a Unix timestamp in seconds.
5. Rethrow all other errors.

## The program

The program makes two model calls: one through `claude`, which uses the environment token or the stored login, and one through an application-owned account with no connected tokens.

```ts title="handle-failures.ts"
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { APICallError, type LanguageModel, generateText } from 'ai';
import pg from 'pg';

import {
  AccountStore,
  ClaudeAuthError,
  claude,
  createClaudeAccounts,
} from '@deepagents/providers/claude';

async function ask(model: LanguageModel) {
  try {
    const { text } = await generateText({
      model,
      prompt: 'Say hello in one word.',
      maxRetries: 0, // This program decides when to try again.
    });
    return { ok: text };
  } catch (error) {
    return describe(error);
  }
}

function describe(error: unknown) {
  if (error instanceof ClaudeAuthError) {
    return { failed: 'authentication', code: error.code };
  }
  if (!APICallError.isInstance(error)) throw error;
  if (error.statusCode === 401) {
    return { failed: 'token rejected' };
  }
  if (error.statusCode !== 429) throw error;

  const header = (name: string) =>
    error.responseHeaders?.[`anthropic-ratelimit-unified-${name}`];
  if (header('status') !== 'rejected') {
    // Not a usage limit of the account: show what Anthropic sent.
    return {
      failed: 'rate limited',
      status: header('status'),
      retryAfter: error.responseHeaders?.['retry-after'],
    };
  }
  return {
    failed: 'usage limit',
    window: header('representative-claim'), // five_hour or seven_day
    sevenDayUtilization: Number(header('7d-utilization')),
    resetsAt: new Date(Number(header('reset')) * 1000).toISOString(),
    extraUsage: header('overage-disabled-reason'),
  };
}

console.log('login:', await ask(claude('claude-haiku-5-5')));

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
  schema: 'public',
});
const accounts = createClaudeAccounts({
  store: new AccountStore(database, { clock: globalThis }),
  clock: globalThis,
});
const model = accounts.provider('user-42')('claude-haiku-5-5');
console.log('account:', await ask(model));
await pool.end();
```

Output with `CLAUDE_CODE_OAUTH_TOKEN=not-a-real-token`:

```
login: { failed: 'token rejected' }
account: { failed: 'authentication', code: 'not-connected' }
```

Output with no environment token and no stored login:

```
login: { failed: 'authentication', code: 'not-connected' }
account: { failed: 'authentication', code: 'not-connected' }
```

Output with a stored login at its 7-day limit:

```
login: {
  failed: 'usage limit',
  window: 'seven_day',
  sevenDayUtilization: 1,
  resetsAt: '2026-11-01T19:00:00.000Z',
  extraUsage: 'org_level_disabled'
}
account: { failed: 'authentication', code: 'not-connected' }
```

## Why it works

The AI SDK exposes Anthropic model request failures as `APICallError`, retaining the HTTP status and response headers. Subscription responses can include `anthropic-ratelimit-unified-*` headers describing the status, utilization, and reset time of account limits: `5h` for five hours and `7d` for seven days. A stored login and an application-owned account both throw `ClaudeAuthError` when they cannot give a usable token; an account also throws it when it cannot list models. In this example, the owner has no tokens, so the provider throws `not-connected` before sending a request.

## Things to know

- **`ClaudeAuthError` codes.** The class covers both sources of tokens, but the next step differs. Your code knows which one it called.
  - `not-connected`: there is no usable login. For an account, call `connect`. For a stored login, run `claude auth login`.
  - `refresh-token-invalid`: the login expired, or the user revoked it. For an account, the provider deleted the tokens; call `connect`. For a stored login, the provider keeps the tokens; run `claude auth login`.
  - `refresh-failed`: the refresh did not complete. Try the request again.
  - `invalid-token-response`: Anthropic sent a refresh response that the provider cannot read. Try again later.
  - `access-token-invalid` (accounts only): Anthropic rejected the token after one refresh. Call `connect`.
  - `models-request-failed` (accounts only): `listModels` failed.
- **Default retries repeat requests while the account is at its limit.** Without `maxRetries: 0`, the AI SDK retries HTTP 429 responses twice. If both retries fail, it throws a `RetryError` with the last `APICallError` in `lastError`.
- **A 401 needs a new login.** For an environment token, run `claude setup-token`. For a stored login, run `claude auth login`. The provider does not use the stored login after it rejects an environment token.
- **`anthropic-ratelimit-unified-overage-disabled-reason`** explains why extra usage is unavailable after the account reaches its limit.
- **These headers are part of a private protocol.** Anthropic can change them. See [Model behavior](../../README.md#model-behavior).
