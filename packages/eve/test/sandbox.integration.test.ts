import { waitFor } from '@zukhruf/testing/async';
import { DockerTestbed } from '@zukhruf/testing/docker';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { buildEveApp, worldDatabase } from '@deepagents/eve-testing';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

import { auth, fixture, replies, send, worldEnv } from './eve-app.ts';

const testbed = new DockerTestbed({ environment: process.env });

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

test("a session's sandbox stops when idle, and a second eve process resumes it with its files after the first exits", async (t) => {
  const sandbox = await sandboxEnv(1_000);
  try {
    await using database = await worldDatabase(t.signal);
    const env = { ...worldEnv(database.connectionString, {}), ...sandbox.env };
    await using app = await buildEveApp(fixture('sandbox-fixture'), {
      env,
      skipSandboxPrewarm: false,
      signal: t.signal,
    });

    let sessionId: string;
    {
      await using a = await app.serve(env, t.signal);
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
    await using b = await app.serve(env, t.signal);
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
    const env = { ...worldEnv(database.connectionString, {}), ...sandbox.env };
    await using app = await buildEveApp(fixture('sandbox-fixture'), {
      env,
      skipSandboxPrewarm: false,
      signal: t.signal,
    });
    await using a = await app.serve(env, t.signal);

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
    const env = { ...worldEnv(database.connectionString, {}), ...sandbox.env };
    await using app = await buildEveApp(fixture('sandbox-fixture'), {
      env,
      skipSandboxPrewarm: false,
      signal: t.signal,
    });
    await using a = await app.serve(env, t.signal);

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
