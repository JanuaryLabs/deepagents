# Test primitives

Tests target the repository's current Node.js version. Prefer these native
primitives before adding helpers or dependencies.

`@zukhruf/testing` is for domain-free test primitives. Each area has its own
import path, documented in the package README. Repeated fixture data,
product-specific harnesses, and infrastructure compositions stay with their
tests.

| Need                     | Use                                                                  | Important behavior                                                                                                    |
| ------------------------ | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Strict assertions        | `node:assert/strict`                                                 | Makes methods such as `equal` and `deepEqual` strict by default.                                                      |
| Delay                    | None: a test does not wait a fixed time                              | Wait for a fact, or step a fake clock: see [Waits without a sleep](#waits-without-a-sleep).                           |
| Retry an observation     | `waitFor(check, { signal: t.signal })` from `@zukhruf/testing/async` | The check must throw or reject while waiting. It ends at the test's limit, never at one of its own.                   |
| Measure elapsed time     | `performance.now()`                                                  | Monotonic; not a timestamp, not comparable across processes. Assert only a lower bound (`tests/no-wall-clock-bound`). |
| Temporary directory      | `new TemporaryFiles().directory(prefix)` from `@zukhruf/fs`          | Use with `await using`; cleanup removes the directory and its contents, with retries for a file that is held open.    |
| Resource cleanup         | `using` / `await using`                                              | Calls `Symbol.dispose` / `Symbol.asyncDispose` in reverse declaration order, including after errors.                  |
| Deferred promise         | `Promise.withResolvers()`                                            | Provides `{ promise, resolve, reject }` without capturing callbacks in a promise constructor.                         |
| Disposable timeout       | `using timer = globalThis.setTimeout(...)`                           | Only for a callback that ends something, such as a hung child. Leaving the scope cancels the timer.                   |
| Wait for one event       | `once` from `node:events`                                            | Register before triggering the event; it resolves with the emitted arguments.                                         |
| Current module directory | `import.meta.dirname`                                                | Replaces `fileURLToPath(import.meta.url)` plus `dirname` in Node ESM files.                                           |
| Current Node executable  | `process.execPath`                                                   | Use when spawning another Node process instead of assuming `node` is on `PATH`.                                       |
| Non-mutating sort        | `Array.prototype.toSorted()`                                         | Returns a shallow sorted copy; provide `(a, b) => a - b` for numbers.                                                 |
| Promise bound to a test  | `untilAborted(promise, t.signal)` from `@zukhruf/async`              | Rejects with the test's abort reason; it does not cancel the underlying operation.                                    |

## Established patterns

A wait in a test ends at the test's own limit, `t.signal`, never at a number of
its own, so a hanging test fails at the runner's per-test limit. The
`tests/no-own-wait-limit` lint rule reports `t.waitFor`, a wait that takes no
signal, and an `AbortSignal.timeout` whose reason the test does not read.

Wait for a fact that only a read shows with `waitFor` from
`@zukhruf/testing/async`, asserting inside the check:

```ts
await waitFor(() => assert.equal(messages.length, 2), { signal: t.signal });
```

`waitFor` retries every error. On abort it rejects with `t.signal.reason` and the
last error of the check as its `cause`.

`retryUntilReady` from `@zukhruf/testing/async` is for readiness where no test
context exists, such as applying a store's declaration while its server starts. It retries a
probe on p-retry's options; the `tests/no-assert-in-retry-until-ready` lint
rule refuses a probe that polls an assertion, which belongs in `waitFor`:

```ts
const queryable = new NodePostgresQueryable(pool);
await retryUntilReady(
  () =>
    PostgresStreamStore.declaration(schema).apply(queryable, { rows: 'keep' }),
  {
    retries: 9,
    minTimeout: 100,
    shouldRetry: ({ error }) => isTransientPostgresStartupError(error),
  },
);
```

Declare resources after their disposable parent so reverse-order cleanup closes
handles before deleting the directory:

```ts
await using directory = await new TemporaryFiles().directory('test-');
await using file = await open(join(directory.path, 'data.txt'), 'w');
```

Wait for an event with `untilAborted(promise, t.signal)` from `@zukhruf/async`,
or `once(emitter, name, { signal: t.signal })`:

```ts
await untilAborted(workerFinished, t.signal);
```

If an operation accepts a signal, pass it `t.signal` so the operation itself is
cancelled. A test whose subject is the abort keeps its own signal and asserts
its reason. Do not race a promise against a timer, also not to show that the
promise is still pending: `tests/no-timer-race` or `tests/no-sleep` reports it.
Use the second way below.

### Waits without a sleep

A fixed wait is slow when it is long, fails on a busy machine when it is short,
and never proves what it waits for. `tests/no-sleep` reports it, also inside a
helper, so never hide a sleep in one. Take the first way that fits:

1. Await an event that the code publishes, or a promise that the test opens, such
   as a `Latch` from `@zukhruf/async`. A fake that must be slow waits on that
   promise.
2. To see that nothing more happens, `await clock.tick(0)` of a `TestClock` from
   `@zukhruf/testing/clock`. It returns when the promise work of this process has
   run; it does not see a file, a socket or another process.
3. When the code waits on time, give it a `TestClock` as its clock input and step
   it with `clock.tick(ms)`.
4. For a fact that nothing pushes, `waitFor(check, { signal: t.signal })` from
   `@zukhruf/testing/async`.

"Nothing happened" proves nothing unless a fact shows that the thing could have
happened. Here the close has reached the cleanup that the test holds, so a close
that did not await the cleanup would have settled:

```ts
let closed = false;
const closing = session.close().then(() => {
  closed = true;
});
await untilAborted(cleanupStarted.wait(), t.signal);
await using clock = new TestClock(t, Date.UTC(2026, 0, 1));
await clock.tick(0);
const closedBeforeCleanup = closed;
cleanupHeld.open();
await closing;
assert.equal(closedBeforeCleanup, false);
```

A test that asserts a lower bound on a measured duration needs real time to pass:
measure it with `performance.now()` and wait with `waitFor`, as the slow tool of
`packages/agent/src/plugins/mcp/mcp.integration.test.ts` does for 300 ms:

```ts
const called = performance.now();
await waitFor(() => assert.ok(performance.now() - called >= 300), {
  signal: t.signal,
});
```

## Streams

Use `ReadableStream.from(chunks)` for a fixed sequence, `Array.fromAsync(stream)`
to collect a successful stream, and `text` from `node:stream/consumers` to decode
text. Keep pull-driven sources local when a test observes backpressure or a
custom cancellation hook.

`StreamHarness` provides controlled producers and disposable readers:

```ts
import { StreamHarness } from '@zukhruf/testing/streams';

const streams = new StreamHarness();

it('reads a controlled response', async () => {
  using source = streams.source<string>();
  await using reader = streams.reader(source.stream);
  const first = reader.read();
  source.enqueue('first');
  assert.deepEqual(await first, { done: false, value: 'first' });

  source.enqueue('second');
  source.close();
  assert.deepEqual(await reader.collectUntilError(), {
    status: 'completed',
    chunks: ['second'],
  });
});
```

Each `source<T>()` returns an independent stream with `enqueue`, `close`, `error`,
and a read-only `state`: `open`, `closed`, `errored`, or `cancelled`. `closed`
means the producer requested closure; queued chunks still drain. Native stream
rules apply: enqueue or close after closure throws, and an error discards unread
chunks, including those queued before closure. Disposal closes only an open
source and is safe after cancellation or failure.

`reader(stream)` immediately acquires the native reader lock without reading or
buffering ahead. `read()` preserves native results and errors. `collectUntilError()`
collects only the remaining chunks and returns either `{ status: 'completed', chunks }`
or `{ status: 'errored', chunks, error }`, including when the error is `undefined`.
Disposal cancels unfinished consumption through the locked reader and releases
the lock. It does not rethrow an existing stream failure, but a failing cancellation
hook still rejects disposal. Use `untilAborted(promise, t.signal)` separately
when a test needs a deadline. AI message chunks, transport behavior, and runtime fixtures stay local.

## HTTP servers

Use `HttpServer` of `@zukhruf/net/http` for a disposable loopback server with a native request handler:

```ts
import { TcpEndpoint } from '@zukhruf/net';
import { HttpServer } from '@zukhruf/net/http';

await using server = await new HttpServer((_request, response) => {
  response.end('hello');
}).serve(new TcpEndpoint());
const response = await fetch(server.origin);
```

`serve(new TcpEndpoint())` binds `127.0.0.1` on an available port and resolves
after listening. The serving exposes `origin` and `address`; `close()` stops it
early. Close and disposal stop accepting connections, destroy each connection the
server accepted, also an upgraded one, and wait until each has closed, including
after scope failure. Work started by handlers remains caller-owned. A handler that
reads a value built from its own serving's origin needs the serving typed
(`await using server: HttpServing<SocketAddress> = ...`), because TypeScript cannot
infer it from the handler. Routes, body parsing, error responses, request
recording, and protocol assertions stay in the tests.

## Databases

All database engines use instance acquisition and disposable handles. SQLite
owns a local file and native connection:

```ts
import { Sqlite } from '@zukhruf/testing/sqlite';

const sqlite = new Sqlite();

it('stores a record', async () => {
  await using database = await sqlite.database();
  database.connection.exec('CREATE TABLE records (id INTEGER)');
  // Product-specific stores can receive database.connection or database.path.
});
```

Each `Sqlite.database()` call creates a fresh file-backed database. Its handle
exposes `path`, a native `DatabaseSync` connection, and bound `cleanup()`.
Disposal closes the connection before removing the temporary directory, including
WAL files, on success or failure. Close any additional connections before that
scope exits. SQLite requires no Docker or global setup and does not share files
across acquisitions. Product stores and schema setup stay in their own tests.

To test contention against an existing SQLite file, acquire a timed write lock:

```ts
await using lock = await sqlite.writeLock(database.path, 200);
// Exercise a caller that must wait for the other writer to finish.
```

`writeLock(path, durationMs)` returns after a separate Node process acquires
`BEGIN IMMEDIATE`. That process releases the lock after the explicit duration,
even when the caller blocks in a synchronous SQLite operation. Disposing the
handle stops and awaits the process early; acquisition failures reject with the
child's error. The process also exits when its parent disconnects. The helper
does not change the caller's busy timeout, schema, or data.

DuckDB owns an in-memory instance and its native connection:

```ts
import { DuckDB } from '@zukhruf/testing/duckdb';

const duckdb = new DuckDB();
await using database = await duckdb.database();
await database.connection.run('CREATE TABLE records (id INTEGER)');
```

Each `DuckDB.database()` call creates an independent database without Docker or
global setup. The handle exposes the native `DuckDBConnection` and bound
`cleanup()`. Disposal closes the connection before the instance, including on
failure. SQL fixtures and product adapter wiring stay in their own tests.

BigQuery owns an isolated dataset in an explicitly selected cloud project:

```ts
import { BigQuery } from '@zukhruf/testing/bigquery';

const bigquery = new BigQuery({ projectId, location });
await using database = await bigquery.dataset();
await database.dataset.query('CREATE TABLE records AS SELECT 1 AS id');
const [rows] = await database.dataset.query('SELECT * FROM records');
```

Each `BigQuery.dataset()` call creates a unique dataset and exposes the native
Google Cloud `Dataset` as `dataset`. Its `query()` and `createQueryJob()` methods
already supply the dataset and location. Bound `cleanup()` and asynchronous
disposal delete the dataset and its contents once, including tables and views.
Acquisition and cleanup errors reject; callers own credentials, project/location
selection, fixtures, adapter wiring, and any skip policy. No Docker is involved.
The primitive's live integration tests require both
`TEXT2SQL_BIGQUERY_PROJECT_ID` and `TEXT2SQL_BIGQUERY_LOCATION`; the SDK resolves
credentials through its normal authentication configuration.

### Database servers

The `@zukhruf/nx/test` plugin infers `test` targets from `*.test.*` files outside
Vitest projects. It supplies the command, reporters, and a 300-second per-test
timeout. Compaction and devtool-history override the timeout to 10 seconds.
`nx.json` adds module mocks and the build dependency. JUnit reports are written
to each project's `test-results.xml`.

For PostgreSQL, MySQL, and SQL Server, create an engine instance and acquire a
disposable database for each test:

```ts
import { Postgres } from '@zukhruf/testing/postgres';

const postgres = new Postgres({ environment: process.env });

it('stores a record', async () => {
  await using database = await postgres.database();
  // Hand Postgres stores database.pool(); the handle ends that pool before the drop.
  // Close any other application clients before scope exit.
});
```

`Postgres`, `Mysql`, and `SqlServer` use instance methods only. Constructors store
configuration without starting anything. Each `database()` call finds or creates
a shared server and returns a fresh database. `await using` drops that database
on normal scope exit and on failure. Concurrent calls on the same instance are
independent. These classes work with Nx, plain `node --test`, or another runner;
no setup file or database project tags are required.

Docker reserves a deterministic name derived from the image and configuration.
Concurrent processes attach to the same container and wait for readiness;
Docker labels alone do not enforce uniqueness. Servers are shared on the same
Docker daemon across files, projects, process restarts, and test runs. Different
images, passwords, or labels select separate servers. Supply a unique label when
a verification suite must own a separate server. The constructor's `database`
option is used by `start()`; `database()` always creates a unique name.

A shared server has the label `dev.zukhruf.testing.server`, which holds the
fingerprint of its request. At the end of a run that used Docker, the run's
reaper removes each shared server older than its time to live (TTL) of 1 day,
unless a test process still holds a lease on it (zukhruf testing ADR 0019). The
reaper also drops the databases of a killed test process in that run. A readiness
failure leaves the shared server available for diagnosis; one caller must not
stop a server another caller may be using.

List the shared containers and, after their tests finish, stop the selected IDs:

```sh
docker ps -a --filter label=dev.zukhruf.testing.server
docker stop <container-id> [<container-id> ...]
```

Servers from `@zukhruf/testing` before ADR 0019 carry the label
`dev.zukhruf.testing.shared=1` instead. The current version does not see them;
stop them once with the same commands and that filter.

These containers use Docker's `--rm` option, so stopping also removes them.
Do not clean up a server while other tests are using it. The next acquisition
creates a replacement. Image tags are part of the configuration; explicitly
clean up to pick up a newer image behind the same tag.

Use `npx nx run <project>:test -- path/to/file.test.ts` for a focused test.
`await using server = await postgres.start()` creates a dedicated container;
disposing that handle stops its container. For other services, use a `Docker`
instance's `serve(options)` (a dedicated server) or `reuse(options)` (a shared
one); both return a `ServiceContainer` with `host`, `port`, bound `exec()` and
`cleanup()`. `start(options)` starts a container without a published port.
Explicit disposal of a reused container stops it for every caller. Engine
`database()` handles only drop their isolated database. MySQL handles provide
`query()`. Context's SQL Server tests wait until the store's full-text index has indexed
every written row with `waitForFtsReady(queryable, t.signal)` from
`packages/context/src/testing/wait-for-fts-ready.fixture.ts`; the test's signal bounds
the wait, because a fresh index's first population takes about 11 s under load.

ClickHouse uses a dedicated server so tests can create server-wide users, roles,
and functions without sharing them with another suite. Select the image explicitly:

```ts
import { ClickHouse } from '@zukhruf/testing/clickhouse';

const clickhouse = new ClickHouse({
  docker,
  image: 'clickhouse/clickhouse-server:25.8.28.1',
});
await using server = await clickhouse.start();
await server.exec(['clickhouse-client', '--query', 'SELECT 1']);
```

`start()` waits for a successful query and returns the existing `Container` handle
with `host`, `port`, `exec()` and disposal. It retains the 2 GiB memory limit.
Database schemas, users, grants and read-only settings belong to each test suite.

When a harness returns a resource to its caller, use native
`AsyncDisposableStack`: register dependencies with `use()` or `defer()`, then
transfer ownership with `move()` after initialization succeeds. Its
`disposeAsync()` releases resources in reverse order, even if one cleanup fails.
This avoids keeping an acquisition callback open with deferred promises.

When a test launches a separate `node --test` runner, clear `NODE_TEST_CONTEXT`
in the child's environment. Inheriting that worker marker makes Node treat the
new runner as recursive and skip its files. Assert that child tests actually
ran, as well as checking their exit code.

### Local and remote Docker tests

The context, text2sql, and agent Nx test targets default to the
`limerence-dokploy` Docker context (Hetzner). Each project's `.env.test` sets
this value when `DOCKER_CONTEXT` is unset or empty; a nonempty environment value
takes precedence. For a run that uses `DOCKER_HOST`, also set
`DOCKER_CONTEXT=default`, as CI does. `@zukhruf/testing` gives `DOCKER_HOST`
precedence over the context, as the Docker CLI does. These defaults apply only to the test
targets and leave the Docker CLI's globally selected context unchanged.

```sh
npx nx run @deepagents/context:test
# Use the engine of DOCKER_HOST (devbox's local engine), as CI does:
DOCKER_CONTEXT=default npx nx run @deepagents/context:test
# Docker test projects run beside each other and beside other tasks:
npx nx run-many -t test --projects=@deepagents/context,@deepagents/text2sql,@deepagents/agent
```

Docker test projects get the same `@zukhruf/nx/test` command as every other
project: no tag, no global setup and no `--test-force-exit`. Each test process
of `@zukhruf/testing` exits by itself, and its run's reaper removes what an
exited or killed run left on the engine. A test file whose process a leaked
handle keeps alive fails 10 s after its last test and names its open handles.

These targets disable Nx test caching. Nx runs them beside other tasks, locally
and in CI (zukhruf #6729). Within a project, the `@zukhruf/nx` test runner starts
`os.availableParallelism() - 1` test files at once and runs the tests of each
file at the same time, on a local engine and on an SSH engine, until a limit
shared by every run of the machine replaces that default (zukhruf #6828). On
`limerence-dokploy` on 2026-10-30, the context tests passed in parallel (1568 of
1568, 1 skipped) in 19.6 minutes, with no SSH error and at most 34 SSH processes. With `--test-concurrency=1`, the same tests took more than 73 minutes.

Files or globs after `--` replace the test selection, so include every one you
want to run. A Node flag alone keeps the selection:

```sh
npx nx run @deepagents/context:test -- --test-timeout=600000
npx nx run @deepagents/context:test -- --test-timeout=600000 "test/postgres/**/*.test.ts"
```

A second shell reads the words after `--`: a `$`, a backtick or a backslash in a
`--test-name-pattern` changes the pattern, and a run where no test matches still
exits 0. [Running tests](./AGENTS.md#running-tests) in `AGENTS.md` has the safe
form, the check of the output, and the three projects that need `--args`.

A single case can still start multiple containers, and separate Nx invocations can
overlap.

`Docker`, `Postgres`, `Mysql`, and `SqlServer` support local Unix sockets and SSH
endpoints. A local engine publishes test ports on 127.0.0.1. On an SSH engine,
a test reaches a published port directly at the engine host's address (OpenSSH's
`HostName`, resolved on this machine), not through an SSH channel (zukhruf
testing ADR 0049). Use `handle.host`, `handle.port`, or
`handle.connectionString`; do not construct `localhost` URLs from a port
returned by `docker port`. SSH uses the normal SSH configuration, agent, jump
hosts, and host-key checks.

`await using fixture = await docker.directory()` creates a fixture on the
Docker host. Pass `fixture.path` to a bind mount, then use `mkdir`, `writeFile`,
`readFile`, `chmod`, and `symlink` on the fixture. Build contexts, Dockerfiles,
and seccomp files read by the Docker CLI remain local. SQL Server image choices
and architecture-specific tests use `docker.info().architecture`.

Container helpers default to one CPU and 1 GiB RAM, SQL Server to 3 GiB, and
ClickHouse tests to 2 GiB. Database containers use private IPC. When testing
another container API, give it `await testbed.defaults()`: its `Labels` are the
current run's labels, so the run's reaper finds what that API created. Spread
these defaults before explicit options. Sandbox tests import their public APIs
directly.

Normal disposal removes owned containers with their anonymous volumes. A killed
test process does not dispose its handles. Each test process is a run of its
own and holds the run's reaper container on the engine; after the process ends,
the reaper removes the run's labeled containers and volumes, drops the databases
the run recorded on shared servers, and removes the run's host directories
(zukhruf testing ADR 0048). Managed Docker sandbox volumes inherit the sandbox
labels. Images and build caches remain.

GitHub CI explicitly uses the runner's Unix socket. It requires no personal
server or Hetzner secrets.
