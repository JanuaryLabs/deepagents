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
the container one-off (`ContainerSandboxStrategy.createSandboxMethods`) and
the Microsandbox one-off (`createMicrosandboxSandbox`). It wraps the eleven
session operations so that each rejects with a plain `Error` once the sandbox
was released and otherwise runs the backend's optional `assertCurrent` first,
and it runs the release once. The message and `assertCurrent` are its
parameters; the chat handle's `resume` and the one-offs' `dispose` stay with
each consumer. The Daytona one-off (`createDaytonaSandbox`, #5132 S2 step 8)
is its fourth consumer.

The buffered stream calls, `streamCalls` (`readFile` wraps the bytes of
`readBinaryFile` in `ReadableStream.from([bytes])`; `writeFile` reads the
stream with `new Response(content).bytes()` and calls `writeBinaryFile`), were
extracted at their third place: the container and Daytona sessions held two
identical copies, and the MXC session (#6568, now the host sandbox session of
`host/host-sandbox.ts`, #6569) a third (#4623). Microsandbox
streams both natively through `fs.readStream` and `fs.writeStream`, so it
never held a copy.

No sandbox session code is copied now. The code moved from `@deepagents/context` (`src/lib/sandbox`) to this package on 2026-12-10 (#7361).
