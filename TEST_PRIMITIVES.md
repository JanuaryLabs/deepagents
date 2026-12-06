# Test primitives

Tests target the repository's current Node.js version. Prefer these native
primitives before adding helpers or dependencies.

`@zukhruf/testing` is for domain-free test primitives. Each area has its own
import path, documented in the package README. Repeated fixture data,
product-specific harnesses, and infrastructure compositions stay with their
tests.

| Need                     | Use                                                                  | Important behavior                                                                                                 |
| ------------------------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Strict assertions        | `node:assert/strict`                                                 | Makes methods such as `equal` and `deepEqual` strict by default.                                                   |
| Delay                    | `setTimeout` from `node:timers/promises`                             | Alias it to `sleep`; it supports `AbortSignal` and avoids hand-written promises.                                   |
| Retry an observation     | `waitFor(check, { signal: t.signal })` from `@zukhruf/testing/async` | The check must throw or reject while waiting. It ends at the test's limit, never at one of its own.                |
| Measure a deadline       | `performance.now()`                                                  | Monotonic elapsed time; do not use it as a timestamp or compare it across processes.                               |
| Temporary directory      | `new TemporaryFiles().directory(prefix)` from `@zukhruf/fs`          | Use with `await using`; cleanup removes the directory and its contents, with retries for a file that is held open. |
| Resource cleanup         | `using` / `await using`                                              | Calls `Symbol.dispose` / `Symbol.asyncDispose` in reverse declaration order, including after errors.               |
| Deferred promise         | `Promise.withResolvers()`                                            | Provides `{ promise, resolve, reject }` without capturing callbacks in a promise constructor.                      |
| Disposable timeout       | `using timer = globalThis.setTimeout(...)`                           | Node timers implement `Symbol.dispose`, which cancels the timer when its scope exits.                              |
| Wait for one event       | `once` from `node:events`                                            | Register before triggering the event; it resolves with the emitted arguments.                                      |
| Current module directory | `import.meta.dirname`                                                | Replaces `fileURLToPath(import.meta.url)` plus `dirname` in Node ESM files.                                        |
| Current Node executable  | `process.execPath`                                                   | Use when spawning another Node process instead of assuming `node` is on `PATH`.                                    |
| Non-mutating sort        | `Array.prototype.toSorted()`                                         | Returns a shallow sorted copy; provide `(a, b) => a - b` for numbers.                                              |
| Promise bound to a test  | `untilAborted(promise, t.signal)` from `@zukhruf/async`              | Rejects with the test's abort reason; it does not cancel the underlying operation.                                 |

## Established patterns

A wait in a test ends at the test's own limit, `t.signal`, never at a number of
its own, so a hanging test fails at the runner's per-test limit. The
`zukhruf/no-own-wait-limit` lint rule reports `t.waitFor`, a wait that takes no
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
probe on p-retry's options; the `zukhruf/no-assert-in-retry-until-ready` lint
rule refuses a probe that polls an assertion, which belongs in `waitFor`:

```ts
const { session } = new PostgresStoreDatabase(pool, schema);
await retryUntilReady(
  () =>
    PostgresStreamStore.declaration(schema).apply(session, { rows: 'keep' }),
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
its reason. Keep races where a timeout means success or returns a fallback value
local, because they have different semantics.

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
import { Docker, TestRun } from '@zukhruf/testing/docker';
import { Postgres } from '@zukhruf/testing/postgres';

const docker = new Docker({ testRun: TestRun.fromEnvironment(process.env) });
const postgres = new Postgres({ docker });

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
reaper removes each shared server older than its time to live (TTL) of 7 days,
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

Use `nx run <project>:test --args="path/to/file.test.ts"` for a focused test.
`await using server = await postgres.start()` creates a dedicated container;
disposing that handle stops its container. For other services, use a `Docker`
instance's `serve(options)` (a dedicated server) or `reuse(options)` (a shared
one); both return a `ServiceContainer` with `host`, `port`, bound `exec()` and
`cleanup()`. `start(options)` starts a container without a published port.
Explicit disposal of a reused container stops it for every caller. Engine
`database()` handles only drop their isolated database. MySQL handles provide
`query()`. Context's SQL Server tests wait for the context store's full-text
catalogs with `waitForFtsReady(connectionString)` from
`packages/context/test/sqlserver/wait-for-fts-ready.ts`.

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
`DOCKER_CONTEXT=default`, as CI does. The setup's endpoint resolver gives
`DOCKER_HOST` precedence over the context. These defaults apply only to the test
targets and leave the Docker CLI's globally selected context unchanged.

```sh
nx run @deepagents/context:test
# Use the engine of DOCKER_HOST (devbox's local engine), as CI does:
DOCKER_CONTEXT=default nx run @deepagents/context:test
# Docker test projects run beside each other and beside other tasks:
nx run-many -t test --projects=@deepagents/context,@deepagents/text2sql,@deepagents/agent
```

For projects tagged `test:docker`, the `@zukhruf/nx/test` plugin adds
`--test-global-setup` with `@zukhruf/testing/docker-global-setup` and
`--test-force-exit`. Setup resolves the Docker endpoint once, pins its Unix or
SSH address for the test processes, and recovers resources left by exited runs
on that endpoint.

These targets disable Nx test caching. Nx runs them beside other tasks, locally
and in CI (zukhruf #6729). Within a project, the `@zukhruf/nx` test runner starts
`os.availableParallelism() - 1` test files at once and runs the tests of each
file at the same time, on a local engine and on an SSH engine, until a limit
shared by every run of the machine replaces that default (zukhruf #6828). On
`limerence-dokploy` on 2026-10-30, the context tests passed in parallel (1568 of
1568, 1 skipped) in 19.6 minutes, with no SSH error and at most 34 SSH processes. With `--test-concurrency=1`, the same tests took more than 73 minutes.

`--args` replaces the test selection; include every file or glob you want to run.
To change flags and select multiple globs, start the value with a flag:

```sh
nx run @deepagents/context:test \
  --args='--test-timeout=600000 "src/**/*.test.ts" "test/**/*.test.ts"'
```

Nx removes the first and last quotes when the value starts with a quote, so
`--args='"src/**/*.test.ts" "test/**/*.test.ts"'` runs no tests. A
single case can still start multiple containers, and separate Nx invocations can
overlap. Other Node.js projects use the same inferred test
command without the Docker setup and force-exit flags.

`Docker`, `Postgres`, `Mysql`, and `SqlServer` support local Unix sockets and SSH
endpoints. Published test ports bind to the engine host's loopback interface.
For SSH, each handle exposes a local loopback port forwarded with OpenSSH.
Acquisition waits for SSH authentication and a private Unix-socket listener;
client streams share that connection instead of starting an SSH login per query
connection. The handle owns the SSH process and its temporary socket directory.
Use `handle.host`, `handle.port`, or `handle.connectionString`; do not construct
`localhost` URLs from a port returned by `docker port`. Forwarded ports belong
to the acquiring process and expire when its handle is disposed. SSH uses the
normal SSH configuration, agent, jump hosts, and host-key checks. It needs both
remote Docker access and permission to forward TCP connections.

`await using fixture = await docker.directory()` creates a fixture on the
Docker host. Pass `fixture.path` to a bind mount, then use `mkdir`, `writeFile`,
`readFile`, `chmod`, and `symlink` on the fixture. Build contexts, Dockerfiles,
and seccomp files read by the Docker CLI remain local. SQL Server image choices
and architecture-specific tests use `docker.info().architecture`.

Container helpers default to one CPU and 1 GiB RAM, SQL Server to 3 GiB, and
ClickHouse tests to 2 GiB. Database containers use private IPC. When testing
another container API, pass `docker.defaults` directly to that API. It
provides `resources` and the current run's ownership `labels`, so construct
`Docker` with `TestRun.fromEnvironment(process.env)`: without it, the labels are
empty and global teardown cannot identify resources left by a killed run.
Spread these defaults before explicit options; merge nested `resources` or
`labels` when overriding individual settings. Sandbox tests import their public
APIs directly.

Normal disposal closes SSH connections and removes owned containers with their
anonymous volumes. A killed test process does not dispose its handles. Global
teardown synchronously removes labeled disposable containers and their
anonymous volumes, labeled volumes, and recorded paths, including local SSH
sockets. Managed Docker sandbox volumes inherit the sandbox labels. Shared
database servers remain running until explicitly cleaned up. Images and build
caches also remain.

Each test process and each Docker or SSH command it starts has a process record.
A run keeps its records until every recorded process has exited. If cleanup
fails, for example because the host is unreachable, global teardown reports
the error, sets exit code 1, and retains the records under
`$XDG_STATE_HOME/zukhruf-testing/docker-runs/` (`~/.local/state` when unset).
The next run on that endpoint, from any project run by the same user, retries
cleanup once the previous runner and all recorded processes have exited.
Never delete these records to hide a cleanup failure.

An SSH forward closes when the process that opened it exits or is killed. The
forward runs `cat` in a remote shell, so the SSH user needs shell access on the
host.

GitHub CI explicitly uses the runner's Unix socket. It requires no personal
server or Hetzner secrets.
