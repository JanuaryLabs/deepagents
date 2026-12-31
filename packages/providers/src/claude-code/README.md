# Claude Code model provider

One request is one user text, a JSON schema, a token cap and an effort. Nothing
else is taken: streaming, tools, system messages, a conversation, a temperature
and any other setting are refused with the AI SDK's
`UnsupportedFunctionalityError`, because Claude Code cannot apply them. For those,
use [`@deepagents/providers/claude`](../claude/README.md).

```ts
import { Output, generateText } from 'ai';
import { z } from 'zod';

import { claudeCode } from '@deepagents/providers/claude-code';

const { output } = await generateText({
  model: claudeCode('claude-haiku-5-5'),
  prompt: 'Do these two tickets ask for the same work? …',
  output: Output.object({
    schema: z.object({ rationale: z.string(), score: z.int() }),
  }),
  maxOutputTokens: 4096,
  providerOptions: { anthropic: { effort: 'low' } },
});
```

`maxOutputTokens` does not stop the model. Claude Code sends a higher cap than the one
it is asked for, so the provider compares the reply with yours and rejects a longer
one, which is spent by then: with a cap of 50, a reply of 853 tokens was. Ask for a
short reply in the prompt too.

`createClaudeCode({ env, clock, onLimit })` creates another provider. Both are
callable `ProviderV4` instances: `claudeCode.languageModel(modelId)` and
`createProviderRegistry({ claudeCode })` work too. Importing the provider starts
nothing.

## Which Claude provider

|                       | `claude`                                       | `claudeCode`                                                         |
| --------------------- | ---------------------------------------------- | -------------------------------------------------------------------- |
| Who sends the request | this package, to Anthropic's Messages endpoint | an unmodified Claude Code on this machine                            |
| Login                 | one: the stored login, a token or an account   | the plan login of Claude Code, or a pool behind `ANTHROPIC_BASE_URL` |
| Needs                 | a login                                        | the `claude` program on the `PATH`, signed in to a plan              |
| Requests              | all of the AI SDK: streaming, tools, history   | one user text, a JSON schema, a token cap and an effort              |
| System prompt         | an identity instruction is put first           | none is added                                                        |
| A plan limit          | an `APICallError` with status 429              | waited out, for the length of one session window                     |
| Fits                  | an agent or a chat                             | many small structured requests, such as the judge of an evaluation   |

## The session

The first request starts one Claude Code session. All requests that are open at
the same time share it, and it ends when none is left. So requests that overlap
cost one start, and requests that follow one another cost one start each. The
wait between two tries of the AI SDK counts as no open request; the wait for a
plan limit counts as one. The session also ends when this process ends, also when
it is killed.

After its last request, let the process end by itself: it waits for the end of the
session and the removal of its temp folder. A `process.exit()` right after the last
reply leaves that folder, with its socket, in the temp directory.

Claude Code keeps no copy of a request on disk. The session starts with
`--no-session-persistence`, and after a request with a random marker no file that had
changed in the home, temp and run-time folders held the marker (Claude Code 2.1.358,
2026-12-31). A pool behind `ANTHROPIC_BASE_URL` has its own log.

`env` is the environment of the session, and `process.env` by default. Its `PATH`
finds `claude`. These variables are removed from it:

- `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`
- `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_MANTLE` and
  `CLAUDE_CODE_USE_ANTHROPIC_AWS`
- `CLAUDE_CODE_USE_VERTEX` and `CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD`
- `CLAUDE_CODE_USE_FOUNDRY`

`ANTHROPIC_CUSTOM_HEADERS` with an `authorization` or `x-api-key` header is refused
before Claude Code starts; other headers are kept. Before the first request, Claude
Code says which credential it spends, and a session that does not spend a plan
login is ended. `ANTHROPIC_BASE_URL` is kept, so a pool of logins behind it can
answer. What Claude Code writes to stderr goes to the stderr of this process.

`clock` is what the waits run on: `globalThis` in a host, a fake clock in a test.

## Plan limits

A request that the plan refuses with a rate limit is asked again after 1 second,
then after twice as long each time, up to 5 minutes. After 5 hours and 15 minutes
it rejects with the code `plan-limit`, because a longer limit is not the one of
the 5-hour window. An abort ends the wait.

`onLimit` tells a host about a wait of two minutes or more, one time for all
requests that wait so long. `over` says that no request has waited two minutes any
longer; others can still wait for less than that:

```ts
const claudeCode = createClaudeCode({
  clock: globalThis,
  onLimit: (state) => {
    console.error(
      state.status === 'waiting'
        ? `The plan limit is reached. Requests wait until ${state.until} at most.`
        : 'No request has waited two minutes for the plan limit any longer.',
    );
  },
});
```

## Errors

The fault of one request is an error of the AI SDK:

| Error                           | When                                                                                                                                                |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UnsupportedFunctionalityError` | the request has a setting that Claude Code cannot apply, or lacks one of the four; `functionality` names them, and no session starts                |
| `APICallError`                  | the API or Claude Code refused this request, or no reply came in ten minutes; the AI SDK tries again when `isRetryable`                             |
| `NoObjectGeneratedError`        | a paid reply does not fit: it is empty, it reached the token cap or the schema was not applied; `usage` has its cost, and the AI SDK does not retry |

A fault that reaches every request is a `ClaudeCodeError`, which the AI SDK does
not retry. Branch on its `code`:

| `code`           | When                                                                                                                | What to do                                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `no-plan-login`  | Claude Code spends another credential than a plan login, or cannot say which one                                    | run `claude auth login`, and unset a credential such as `CLAUDE_CODE_OAUTH_TOKEN` or a custom header; the message says what Claude Code spends |
| `session-failed` | the session did not start, ended, wrote what is not JSON, or for a minute said nothing or asked for no request      | read the message and its `cause`, then send again; the next request starts a new session                                                       |
| `plan-limit`     | the plan refused the request for 5 hours and 15 minutes                                                             | wait for the weekly limit                                                                                                                      |
| `request-failed` | the API gave a fault that a person must clear, such as a failed login, or a fault or a reply that is not known here | read the message                                                                                                                               |

An aborted request rejects with its abort. A `claude` that cannot be started
rejects with the error of `@zukhruf/process`, such as `ProgramNotFoundError`.

A failure that no request waits for is a process warning, with the failure as its
`cause`. It changes the outcome of no request:

| `code` of the warning                         | When                                                   |
| --------------------------------------------- | ------------------------------------------------------ |
| `DEEPAGENTS_PROVIDERS_SESSION_CLEANUP_FAILED` | what an ended session left behind could not be removed |
| `DEEPAGENTS_PROVIDERS_ON_LIMIT_FAILED`        | `onLimit` threw                                        |
