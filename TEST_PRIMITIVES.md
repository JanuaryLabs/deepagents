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

### Database servers

The `@zukhruf/nx/test` plugin infers `test` targets from `*.test.*` files outside
Vitest projects. It supplies the command, reporters, and a 300-second per-test
timeout. Compaction, devtool-history and trajectory override the timeout to 10 seconds.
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

Constructors store configuration without starting anything. Each `database()`
call finds or creates a shared server and returns a fresh database. `await using`
drops that database on normal scope exit and on failure. Concurrent calls on the
same instance are independent. These classes work with Nx, plain `node --test`, or
another runner; no setup file or database project tags are required.

A shared server is chosen by its request: the image and the configuration.
Processes that ask for the same request at the same time attach to the same
container and wait for readiness, across files, projects, and test runs on the
same Docker engine. Different images, passwords, or labels select separate
servers. Supply a unique label when a verification suite must own a separate
server. The constructor's `database` option is used by `start()`; `database()`
always creates a unique name.

A test process uses a shared server until it exits, and the server ends with its
last user, also after a SIGKILL, so a run that overlaps with no other starts its
servers cold (zukhruf `packages/testing/docs/adr/0060`). A readiness timeout
leaves the server running until its last user exits.

Use `npx nx run <project>:test -- path/to/file.test.ts` for a focused test.
`await using server = await postgres.start()` creates a dedicated container;
disposing that handle removes its container. For other services, use a
`DockerTestbed` from `@zukhruf/testing/docker`. Its `serve(body, options)` gives
a `DedicatedServer`, which `cleanup()` or disposal removes; its
`reuse(body, options)` gives a `SharedServer`, which has neither. Both have
`host`, `port` and `container`, whose `exec({ Cmd })` runs a command.
`start(body)` starts a container without a published port. Engine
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
  environment: process.env,
  image: 'clickhouse/clickhouse-server:25.8.28.1',
});
await using server = await clickhouse.start();
await server.container.exec({
  Cmd: ['clickhouse-client', '--query', 'SELECT 1'],
});
```

`start()` waits for a successful query and returns a `DedicatedServer`.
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

### pg-boss on PGlite

In `packages/agent`, a test that needs pg-boss without a server takes its
database from `PglitePgBoss`
(`packages/agent/src/testing/pg-boss-pglite.fixture.ts`), one per test file:

```ts
const pgBoss = new PglitePgBoss();

test('delivers a turn', async () => {
  await using database = await pgBoss.database();
  const boss = await database.boss();
  const queue = await database.turnQueue(boss);
});
```

Each `database()` is a PGlite of its own, loaded from one dump of a migrated
database that the file makes once, so tests that run at the same time share no
row, clock or session. Disposal stops the bosses, then closes the PGlite. It
rejects when a boss reported an error on its `error` event; a test that provokes
one takes it with `database.errors.splice(0)`.

A second `boss()` on the same database is a second host, or the first after its
restart:

```ts
await first.stop({ graceful: false });
const second = await database.boss({ schedule: false });
```

`clocked(startsAt)` gives a database whose bosses, and their SQL, read one
pg-boss `TestClock` that only the test moves. A spy tells when a job has settled:

```ts
await using database = await pgBoss.clocked(Date.UTC(2026, 0, 1));
const boss = await database.boss({ schedule: false });
const spy = boss.getSpy('wakes');
// Send a job to 'wakes' that starts at `runAt`, and work the queue.
await database.passTo(runAt);
await untilAborted(spy.waitForJobWithId(id, 'completed'), t.signal);
```

`passTo(at)` jumps to `at`, where each idle worker polls once and takes one
batch, one job by default; `database.clock.tick(interval)` takes the next. A
worker polls at `at` only when its polling interval has passed since its last
poll, so a jump to just before the due time and then to the due time does not
deliver. Jump once, or step on with `database.clock.tick(interval)`.

- A worker's error is not `instanceof Error`, so assert its `message`.
- Never assert an exact count of polls or errors without a long
  `pollingIntervalSeconds`: a round slower than the interval in real time is
  followed by another at once, also while the clock stands still.
- Release a held transaction before the database's disposal, or the disposal
  waits for it.
- While no boss runs on a clocked database, `pgboss.job_now()` reads real time.

### Local and remote Docker tests

With `DOCKER_HOST` set, as on devbox and in CI, the tests use that engine and
ignore `DOCKER_CONTEXT`, as the Docker CLI does, so no command needs a context
pin ([Running tests](./AGENTS.md#running-tests) in `AGENTS.md`).

Without `DOCKER_HOST`, every project's Nx `test` target uses the local engine at
`/var/run/docker.sock`, whatever the Docker CLI's current context is: Nx loads
the `.env.test` at the workspace root, which sets `DOCKER_CONTEXT=default` when
the variable is unset or empty. A nonempty `DOCKER_CONTEXT` takes precedence. If
the local engine listens on another socket, set `DOCKER_HOST` to it.

A run outside Nx, or with `NX_LOAD_DOT_ENV_FILES=false`, does not load the file.
Without either variable it uses the Docker CLI's current context, which can be
remote.

```sh
npx nx run @deepagents/context:test
# Docker test projects run beside each other and beside other tasks:
npx nx run-many -t test --projects=@deepagents/context,@deepagents/text2sql,@deepagents/agent
```

Docker test projects get the same `@zukhruf/nx/test` command as every other
project: no tag, no global setup and no `--test-force-exit`. Each test process
of `@zukhruf/testing` exits by itself. A test file whose process a leaked
handle keeps alive fails 10 s after its last test and names its open handles.

Nx runs these targets beside other tasks, locally and in CI. Nx caches a green
run of a test target; to repeat it, give `-- --test-random-seed=<n>` with another
number. Each test file waits for a permit before its tests load, so at most
`os.availableParallelism()` test files run at once across every run of this user
with the same temporary folder (zukhruf `packages/nx/docs/adr/0030`). The tests
of a file run at the same time.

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

`DockerTestbed`, `Postgres`, `Mysql`, and `SqlServer` support local Unix sockets and SSH
endpoints. A local engine publishes test ports on 127.0.0.1. On an SSH engine,
a test reaches a published port directly at the engine host's address (OpenSSH's
`HostName`, resolved on this machine) (zukhruf `packages/testing/docs/adr/0049`).
Use `handle.host`, `handle.port`, or `handle.connectionString`; do not construct
`localhost` URLs from a port returned by `docker port`. SSH uses the normal SSH
configuration, agent, jump hosts, and host-key checks.

`await using fixture = await testbed.directory()` creates a fixture on the
Docker host. Pass `fixture.path` to a bind mount, then use `mkdir`, `writeFile`,
`readFile`, `chmod`, and `symlink` on the fixture. `SqlServer` runs one amd64
image on every engine; `SqlServer.emulation({ environment })` gives the `skip`
reason for a claim that holds only where amd64 is native.

The testbed sets no memory or CPU limit on a container (zukhruf
`packages/testing/docs/adr/0047`). When testing another container API, give it
`await testbed.defaults()`: its `Labels` are those of this process's
`DockerOwner`, so what that API created with them goes when the process ends.
Spread these defaults before explicit options. Sandbox tests import their public
APIs directly.

Normal disposal removes owned containers with their anonymous volumes. A killed
test process does not dispose its handles. Each test process has a `DockerOwner`
on the engine; after the process ends, the owner's reaper removes the containers,
volumes, networks and images with its labels, the databases the process created
on shared servers, and its host directories (ADR 0060). Managed Docker sandbox
volumes inherit the sandbox labels. Pulled images and build caches remain.

GitHub CI explicitly uses the runner's Unix socket. It requires no personal
server or Hetzner secrets.
