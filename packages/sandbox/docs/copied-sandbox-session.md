# Copied sandbox session code

The container, Microsandbox and Daytona sessions share what all three build
the same way through `src/session.ts`: the text calls over the
binary calls, the process control (a kill that runs once, a kill on abort, a
`wait` that rejects with the abort reason), reading a spawned process to its
end, the base directory join, and `createByteReadable`, which splits one
interleaved process output into stdout and stderr (Microsandbox, Daytona and
Docker's `engineProcess`; Apple uses it to drain its two pipes). Each was
extracted at its third copy (2026-11-18, #4215, #4623). The three also share
`commandTimeoutIfSet` through `src/session.ts` since 2026-12-25 (6d66bda5): it
says when a `commandTimeout` counts as set, which is any number but 0 and NaN.

The released-sandbox operation guard, `guardSession`, was extracted at its
third place (#5132 S2 step 7, #5372): the chat handle (`chatSandboxHandle`),
the container one-off (`ContainerSandboxStrategy`) and
the Microsandbox one-off (`createMicrosandboxSandbox`). It wraps the eleven
session operations so that each rejects with a plain `Error` once the sandbox
was released and otherwise runs the backend's `assertCurrent` first, and it
runs the release once. The message and `assertCurrent` are its parameters. Each
backend must answer `assertCurrent`: a check, or `'each call rejects'` when its
own calls already reject with `SandboxNotFoundError`. The Daytona one-off
(`createDaytonaSandbox`, #5132 S2 step 8) was its fourth consumer.

Since #11996 the backends share the rest of the shape too. `chatSandboxHandle`
and `disposableSandbox` take a required `readiness`, and `ready` runs it on the
finished sandbox and releases that when it fails; each backend had its own copy.
Every one-off is a `disposableSandbox`, except the virtual one, which has no
guard and calls `ready` itself. `ChatIdentity` gives a chat's sandbox its name
and its labels, and an engine finds and creates a chat's container by it.

The buffered stream calls, `streamCalls` (`readFile` wraps the bytes of
`readBinaryFile` in `ReadableStream.from([bytes])`; `writeFile` reads the
stream with `new Response(content).bytes()` and calls `writeBinaryFile`), were
extracted at their third place: the container and Daytona sessions held two
identical copies, and the MXC session (#6568, now the host sandbox session of
`host/host-sandbox.ts`, #6569) a third (#4623). Microsandbox
streams both natively through `fs.readStream` and `fs.writeStream`, so it
never held a copy.

The code moved from `@deepagents/context` (`src/lib/sandbox`) to this package on 2026-12-10 (#7361).

## Copied with changes

This code is in two places. Until a third place needs it, mirror every fix in
both copies and name both files in the commit.

**`drained` in `apple-container/apple-container-sandbox.ts` → `drained` in `host/host-sandbox.ts`.**
Both turn an output pipe of a process into a web stream through
`createByteReadable`, and keep reading the pipe to its end after a reader
cancels, so the process never writes into a closed pipe.

- The host copy also takes `null` and gives a stream that is already closed.

Why: the host session's process can have no pipe for an output
(`Readable | null`). The Apple `container` CLI is spawned with both pipes
(`ChildProcessWithoutNullStreams`).
