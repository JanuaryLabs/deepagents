# Copied: the Codex test login and Responses stream

The Codex provider moved to @deepagents/providers (#8732, providers ADR 0001).
One of its tests drives `AgentRuntime` and stayed here, so the helpers it
shares with the provider tests are now in two places. Two places wait for a
third (Rule of Three). Mirror every fix in both copies and name their files in
the commit.

| Code                                                      | Copies                                                                                                |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `accessToken`, `login`, `localHome`, `response` (the SSE) | `src/runtime/codex-provider.integration.test.ts`, `packages/providers/test/codex.integration.test.ts` |

- Same: a JWT-shaped access token with an `exp`, a ChatGPT `auth.json` login,
  a temporary `CODEX_HOME` holding it, and a Responses API event stream with a
  reasoning item and either a text message or a `read_marker` function call.
- Differs: the copy here keeps no `mock.module('@napi-rs/keyring')` and no
  `fakeKeyring`: its one test reads the login from `auth.json` and never
  fakes the keyring.
