# Copied: a response body that is not JSON

One catch exists in two places. Each copy is a few lines in packages that run
in different places (this package on Node; devtool's host UI in the browser),
and a shared module would add a dependency for those lines (the user's choice
on 2026-11-25, #5020). Keep the copies, mirror every fix in both, and name both
files in the commit.

The sign-in and the refresh of `src/claude/accounts.ts` each had a copy until
2026-12-25. Both now call that file's private function `responseJson`.

react-genai's copy (`describeUploadFailure` in `zukhruf-chat-transport.ts`) is
gone: a refused upload now throws the AI SDK's `APICallError` with the
response's text as `responseBody`, and parses no JSON (#6223).

| Code                                               | Copies                                                                                                              |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| A `response.json()` that tolerates a non-JSON body | `responseJson` in `src/claude/accounts.ts`, `scheduleError` in `packages/devtool/host/ui/src/app/schedules-data.ts` |

## A `response.json()` that tolerates a non-JSON body

- Same: each caller parses the body with a schema and treats a body that is not
  JSON as no body, so the schema fails and the caller reports the failure it
  reports for a wrong body:

  ```ts
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  ```

  `response.json()` rejects with a `SyntaxError` for a body that does not
  parse. Any other rejection (an aborted or broken body stream) is a different
  failure and propagates.

- Differs: the form, and what the failed schema leads to. `scheduleError` has
  the same two lines inline, in a `.catch()` on `response.json()`. The sign-in
  of `accounts.ts` publishes an `error` status for the pending sign-in, its
  refresh throws `ClaudeAuthError('invalid-token-response')`, and the schedules
  client answers with the HTTP status message.
