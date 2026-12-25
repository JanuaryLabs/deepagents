# Copied: the fakes of the process that belong to one test

The tests of a file run at the same time (ADR 0026 of @zukhruf/nx). Tests that
fake what the code reads from the whole process replace those values once and
let each test set its own, and tests that listen to an event of the whole
process keep only their own test's events. Ezz ruled on 2026-12-02 that
@zukhruf/testing gets no API that replaces a builtin per test, and that such
tests are fixed in their package (#6864).

Inside @deepagents/agent each code reached a third place, so it moved
into the package's own test support, `src/testing/*.fixture.ts`, which
`tsconfig.lib.json` leaves out of the published build. The copy in
@deepagents/context stays a copy across packages, and so does the copy in
@deepagents/providers, whose Claude and Codex tests moved there with the
providers (#8732). Mirror every fix in every copy and name their files in the
commit.

| Code                                                    | Copies                                                                                                                                             |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| The process's values that read the calling test's fakes | `src/testing/per-test-local.fixture.ts`, `packages/context/test/openai-traces.test.ts`, `packages/providers/src/testing/per-test-local.fixture.ts` |
| An event of the process that reaches only its own test  | `src/testing/warnings-recorder.fixture.ts`, `packages/context/test/openai-traces.test.ts`                                                          |

## The process's values that read the calling test's fakes

- Same: a `WeakMap` from the test context to its fake, read through
  `getTestContext()`, which follows the test's async context into every
  callback and promise it starts. The value is replaced once at load and reads
  the calling test's fake, or the real value outside a test and where the test
  set none.

  A `t.mock.method` or `t.mock.property` on these values changes them for every
  test of the process: one test's restore put its neighbour on the real fetch
  and the real login, and the files ran until the runner's limit; one test's
  `Math.random` of 0.5 gave the AI SDK runs of the tests beside it one
  `callId`, so their traces merged.

- Experimental: `TestLocal<T>` holds the map, `set(t, value)` and
  `get(getTestContext())`. The test file calls `getTestContext`, because a file
  that imports it from `node:test` counts as a test file, which exports nothing.
  Each test file keeps the replacement of its own values and its fakes: the
  Claude and Codex files of @deepagents/providers replace `process.env`, `globalThis.fetch` and the
  `AsyncEntry` of a `mock.module('@napi-rs/keyring')` (`fakeEnv`, `fakeFetch`,
  a `t.mock.fn` so a test can count its calls, and `fakeKeyring`), and the
  Claude file also `process.platform` (`fakePlatform`), because the Claude
  provider picks the macOS keychain by the platform. The Codex provider test
  that stays here (`src/runtime/codex-provider.integration.test.ts`) replaces
  `process.env` and `globalThis.fetch` the same way. The HTTP file replaces the
  timers: a timer set in a test that has a fake-timers clock runs on that
  clock, and a clear goes to the timers that made the timer.

- Context: the OpenAI traces file replaces `Math.random`
  (`fakeRandom(t, value)`) with its own `WeakMap`.

- Left: the compaction tests replaced `Date.now` here until the runtime took
  the clock as an input. With telemetry off, the AI SDK runs the step after a
  tool call outside the caller's async context, so `getTestContext()` was
  undefined there and the runtime read the real time. Each test now gives the
  stack its own `clock` (#6864).

## An event of the process that reaches only its own test

- Same: the listener of `process.on('warning')`, `process.on('unhandledRejection')`
  or a diagnostics channel keeps an event only when `getTestContext()` is the
  listening test's context. Node emits a warning on a `process.nextTick` and an
  unhandled rejection in the async context of the promise, so
  `getTestContext()` names the test that emitted it. A listener without the
  check recorded the warnings of every test beside it, and
  `once(process, 'warning')` took the warning of whichever test emitted first.

- Experimental: `new WarningsRecorder(t, getTestContext)` records the process
  warnings of the test `t` from its construction until it is disposed (`using`): `list` holds them
  in order, and `first()` waits for the first and rejects when the test ends
  first. The session-title and runtime tests filter `list` by name; the
  embedded storage tests await `first()`.

- Context: the OpenAI traces file checks inline for `unhandledRejection` and
  reads `console.error` from Node's `console.error` diagnostics channel
  (`new ConsoleErrorsRecorder(t)`, disposed with `using`), copying each call's
  arguments, because console.error changes the array after it publishes it.
