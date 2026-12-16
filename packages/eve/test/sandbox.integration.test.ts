// The process, world and stream helpers are copied from world.integration.test.ts
// (strike 2): builtApp here overlays sandbox-fixture/ on fixture/ and runs eve
// build without --skip-sandbox-prewarm, so the provider's prepare runs. Mirror
// every fix in both files until a third test file needs them.
import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';
import { DockerTestbed } from '@zukhruf/testing/docker';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

const postgres = new Postgres({ environment: process.env });
const testbed = new DockerTestbed({ environment: process.env });
const repoModules = resolve(import.meta.dirname, '../../../node_modules');
const eveBin = join(repoModules, 'eve/bin/eve.js');
const bootstrapBin = join(repoModules, '@workflow/world-postgres/bin/setup.js');
const password = 'sandbox-test';
const auth = `Basic ${Buffer.from(`test:${password}`).toString('base64')}`;
const poolMax = 6;

function node(args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
  return new Command(process.execPath, args, { env, clock: globalThis, cwd });
}

async function succeed(name: string, command: Command, signal: AbortSignal) {
  const run = await command.run({ signal });
  if (run.exitCode !== 0) throw new ExitError(name, run);
}

/** A database with world-postgres's schema, as its `bootstrap` CLI makes it. */
async function worldDatabase(signal: AbortSignal) {
  const database = await postgres.database({ signal });
  await succeed(
    'bootstrap',
    node([bootstrapBin], {
      ...process.env,
      WORKFLOW_POSTGRES_URL: database.connectionString,
    }),
    signal,
  );
  return database;
}

/** The world fixture with this test's agent and sandbox over it, built by `eve build` in a temporary directory. */
async function builtApp(env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const directory = await new TemporaryFiles().directory('eve-sandbox-');
  for (const fixture of ['fixture', 'sandbox-fixture']) {
    await cp(join(import.meta.dirname, fixture), directory.path, {
      recursive: true,
    });
  }
  await symlink(repoModules, join(directory.path, 'node_modules'));
  await succeed(
    'eve build',
    node([eveBin, 'build'], env, directory.path),
    signal,
  );
  return directory;
}

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  assert.ok(address !== null && typeof address === 'object');
  return address.port;
}

/** One `eve start` process, ready once it listens; disposal stops its process group. */
async function startedEve(
  app: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
) {
  const port = await freePort();
  const started = await node(
    [eveBin, 'start', '--host', '127.0.0.1', '--port', String(port)],
    { ...env, PORT: String(port) },
    app,
  ).start({ ready: { line: /Listening on/ }, signal });
  return Object.assign(started, { origin: `http://127.0.0.1:${port}` });
}

async function send(origin: string, path: string, message: string) {
  const response = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ message }),
  });
  assert.equal(response.status, 202, await response.clone().text());
  const body: unknown = await response.json();
  assert.ok(
    typeof body === 'object' &&
      body !== null &&
      'sessionId' in body &&
      typeof body.sessionId === 'string',
  );
  return { sessionId: body.sessionId };
}

interface Fact {
  readonly type: string;
  readonly data: Record<string, unknown>;
}

/** The facts of a session's stream, in order: each line holds `{ at, facts }` or a progress record. */
async function facts(origin: string, sessionId: string): Promise<Fact[]> {
  const response = await fetch(
    `${origin}/eve/v1/session/${sessionId}/stream?startIndex=0&follow=false`,
    { headers: { authorization: auth } },
  );
  assert.equal(response.status, 200);
  return (await response.text())
    .split('\n')
    .filter((line) => line.trim() !== '')
    .flatMap((line) => {
      const parsed: { facts?: Fact[] } = JSON.parse(line);
      return parsed.facts ?? [];
    });
}

/** The replies of the session's settled turns, once it has `turns` of them. */
async function replies(
  origin: string,
  sessionId: string,
  turns: number,
  signal: AbortSignal,
): Promise<unknown[]> {
  const all = await waitFor(
    async () => {
      const read = await facts(origin, sessionId);
      assert.equal(
        read.filter((fact) => fact.type === 'turn.settled').length,
        turns,
      );
      return read;
    },
    { signal },
  );
  return all
    .filter((fact) => fact.type === 'content.completed')
    .map((fact) => fact.data.value);
}

/** The environment, built by the test's own process, that the fixture's sandbox file builds from `env`. */
async function sandboxEnv(idleTimeoutMs: number) {
  const { Labels } = await testbed.defaults();
  const namespace = `eve-test-${randomUUID()}`;
  return {
    namespace,
    env: {
      TEST_SANDBOX_NAMESPACE: namespace,
      TEST_SANDBOX_LABELS: JSON.stringify(Labels),
      TEST_SANDBOX_IDLE_MS: String(idleTimeoutMs),
    },
    environment: new DockerSandboxEnvironment({
      namespace,
      container: { Labels },
    }),
  };
}

/** The containers that carry the namespace's labels, and the chat's when given. */
async function chatContainers(namespace: string, chatId?: string) {
  const client = await testbed.client();
  return client.containers.list({
    all: true,
    filters: {
      label: [
        `deepagents.sandbox.namespace=${namespace}`,
        ...(chatId === undefined ? [] : [`deepagents.sandbox.chat=${chatId}`]),
      ],
    },
  });
}

async function states(namespace: string, chatId: string) {
  return (await chatContainers(namespace, chatId)).map(
    (container) => container.State,
  );
}

/** Removes every container of the test's namespace, each by its id. */
async function removeNamespace(namespace: string): Promise<void> {
  const client = await testbed.client();
  for (const { Id } of await chatContainers(namespace)) {
    if (Id === undefined) continue;
    await (await client.containers.find(Id))?.remove({ force: true });
  }
}

function worldEnv(connectionString: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    TEST_WORLD_URL: connectionString,
    TEST_WORLD_POOL_MAX: String(poolMax),
    TEST_WORLD_QUEUE_CONCURRENCY: String(poolMax - 2),
    TEST_WORLD_DEPLOYMENT_ID: 'eve-sandbox-test-1',
    TEST_EVE_PASSWORD: password,
  };
}

test("a session's sandbox stops when idle, and a second eve process resumes it with its files after the first exits", async (t) => {
  const sandbox = await sandboxEnv(1_000);
  try {
    await using database = await worldDatabase(t.signal);
    const env = { ...worldEnv(database.connectionString), ...sandbox.env };
    await using app = await builtApp(env, t.signal);

    let sessionId: string;
    {
      await using a = await startedEve(app.path, env, t.signal);
      ({ sessionId } = await send(
        a.origin,
        '/eve/v1/session',
        'echo kept > note.txt && pwd',
      ));
      await replies(a.origin, sessionId, 1, t.signal);
      await waitFor(
        async () =>
          assert.deepEqual(await states(sandbox.namespace, sessionId), [
            'exited',
          ]),
        { signal: t.signal },
      );
    }
    await using b = await startedEve(app.path, env, t.signal);
    await send(b.origin, `/eve/v1/session/${sessionId}`, 'cat note.txt');
    const both = await replies(b.origin, sessionId, 2, t.signal);
    t.diagnostic(`replies: ${JSON.stringify(both)}`);

    assert.match(String(both[0]), /\/workspace/);
    assert.match(String(both[1]), /kept/);
    assert.deepEqual(await states(sandbox.namespace, sessionId), ['running']);
  } finally {
    await removeNamespace(sandbox.namespace);
  }
});

test("ending a session deletes its sandbox's container", async (t) => {
  const sandbox = await sandboxEnv(300_000);
  try {
    await using database = await worldDatabase(t.signal);
    const env = { ...worldEnv(database.connectionString), ...sandbox.env };
    await using app = await builtApp(env, t.signal);
    await using a = await startedEve(app.path, env, t.signal);

    const { sessionId } = await send(a.origin, '/eve/v1/session', 'true');
    await replies(a.origin, sessionId, 1, t.signal);
    assert.deepEqual(await states(sandbox.namespace, sessionId), ['running']);

    const ended = await fetch(`${a.origin}/eve/v1/session/${sessionId}/end`, {
      method: 'POST',
      headers: { authorization: auth },
    });
    assert.ok(ended.ok, await ended.text());

    await waitFor(
      async () => assert.deepEqual(await chatContainers(sandbox.namespace), []),
      { signal: t.signal },
    );
  } finally {
    await removeNamespace(sandbox.namespace);
  }
});

test('a session whose sandbox was deleted gets a fresh one without its files', async (t) => {
  const sandbox = await sandboxEnv(300_000);
  try {
    await using database = await worldDatabase(t.signal);
    const env = { ...worldEnv(database.connectionString), ...sandbox.env };
    await using app = await builtApp(env, t.signal);
    await using a = await startedEve(app.path, env, t.signal);

    const { sessionId } = await send(
      a.origin,
      '/eve/v1/session',
      'echo lost > note.txt',
    );
    await replies(a.origin, sessionId, 1, t.signal);
    await sandbox.environment.delete({ chatId: sessionId, userId: 'test' });
    assert.deepEqual(await chatContainers(sandbox.namespace), []);

    await send(
      a.origin,
      `/eve/v1/session/${sessionId}`,
      'cat note.txt 2>/dev/null || echo missing',
    );
    const both = await replies(a.origin, sessionId, 2, t.signal);
    t.diagnostic(`replies: ${JSON.stringify(both)}`);

    assert.match(String(both[1]), /missing/);
    assert.deepEqual(await states(sandbox.namespace, sessionId), ['running']);
  } finally {
    await removeNamespace(sandbox.namespace);
  }
});
