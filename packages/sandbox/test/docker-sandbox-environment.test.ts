import { TemporaryFiles } from '@zukhruf/fs';
import { waitFor } from '@zukhruf/testing/async';
import { DockerTestbed } from '@zukhruf/testing/docker';
import assert from 'node:assert';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  type ChatSandbox,
  type SandboxContext,
  SandboxNotFoundError,
  SandboxNotRunningError,
} from '@deepagents/sandbox';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

import {
  every,
  outcomes,
} from '../src/testing/chat-sandbox-outcomes.fixture.ts';

const temporaryFiles = new TemporaryFiles();
const testbed = new DockerTestbed({ environment: process.env });
const container = await testbed.defaults();

function chat(chatId: string): SandboxContext {
  return { chatId, userId: 'user-1' };
}

function uniqueNamespace(): string {
  return `test-${randomUUID()}`;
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

/** The one container of the chat, found by its labels. */
async function chatContainer(namespace: string, chatId: string) {
  const summaries = await chatContainers(namespace, chatId);
  const summary = summaries.at(0);
  assert.ok(summary, `chat "${chatId}" must have a container`);
  assert.notStrictEqual(summary.Id, '');
  assert.deepStrictEqual(
    summaries.slice(1),
    [],
    `chat "${chatId}" has one container`,
  );
  const found = await (await testbed.client()).containers.find(summary.Id);
  assert.ok(found, `container ${summary.Id} must exist`);
  return found;
}

async function status(namespace: string, chatId: string) {
  const found = await chatContainer(namespace, chatId);
  return (await found.inspect()).State?.Status;
}

/** Removes every container of the test's namespace, by its label. */
async function removeNamespace(namespace: string): Promise<void> {
  const client = await testbed.client();
  for (const { Id } of await chatContainers(namespace)) {
    await (await client.containers.find(Id))?.remove({ force: true });
  }
}

describe('DockerSandboxEnvironment', () => {
  it("keeps the chat's container running under another handle's command when the handle that created it closes", async (t) => {
    const namespace = uniqueNamespace();
    const thisWorker = new DockerSandboxEnvironment({ namespace, container });
    const otherWorker = new DockerSandboxEnvironment({ namespace, container });
    try {
      const creator = await thisWorker.open(chat('c'));
      await using sibling = await thisWorker.open(chat('c'));
      await using other = await otherWorker.open(chat('c'));

      const commands = [sibling, other].map((sandbox, index) =>
        sandbox.run({
          command: `echo started > started-${index}.txt; sleep 3; echo done`,
          abortSignal: new AbortController().signal,
        }),
      );
      await waitFor(
        async () =>
          assert.deepStrictEqual(
            await Promise.all([
              sibling.readTextFile({ path: 'started-0.txt' }),
              sibling.readTextFile({ path: 'started-1.txt' }),
            ]),
            ['started\n', 'started\n'],
          ),
        { signal: t.signal },
      );
      await creator.close();

      const results = await Promise.all(commands);
      assert.deepStrictEqual(
        results.map(({ exitCode, stdout }) => ({ exitCode, stdout })),
        [
          { exitCode: 0, stdout: 'done\n' },
          { exitCode: 0, stdout: 'done\n' },
        ],
      );
      assert.strictEqual(await status(namespace, 'c'), 'running');
      const after = await sibling.run({ command: 'echo still' });
      assert.strictEqual(after.stdout, 'still\n');
    } finally {
      await removeNamespace(namespace);
    }
  });

  it('rejects every operation of a handle with SandboxNotFoundError once its chat is deleted, also after the chat is opened again', async () => {
    const namespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({ namespace, container });
    try {
      await using stale = await environment.open(chat('c'));
      await environment.delete(chat('c'));

      assert.deepStrictEqual(
        await outcomes(stale),
        every('SandboxNotFoundError'),
      );

      await using fresh = await environment.open(chat('c'));
      assert.deepStrictEqual(
        await outcomes(stale),
        every('SandboxNotFoundError'),
      );
      assert.deepStrictEqual(await outcomes(fresh), every('resolved'));
    } finally {
      await removeNamespace(namespace);
    }
  });

  it('rejects resume with SandboxNotFoundError when the container was removed outside, or replaced under its name', async () => {
    const namespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({ namespace, container });
    try {
      await using removed = await environment.open(chat('c'));
      await (await chatContainer(namespace, 'c')).remove({ force: true });
      assert.deepStrictEqual(
        await outcomes(removed),
        every('SandboxNotFoundError'),
      );

      await using replaced = await environment.open(chat('c'));
      const original = await chatContainer(namespace, 'c');
      const client = await testbed.client();
      const { Name: name = '', Config: created } = await original.inspect();
      assert.notStrictEqual(name, '', 'the container has a name');
      await original.remove({ force: true });
      // Platform setup no operation exposes: another container takes the name.
      await using replacement = await testbed.start(
        {
          Image: created?.Image,
          Cmd: ['tail', '-f', '/dev/null'],
          Labels: {
            ...container.Labels,
            'deepagents.sandbox.namespace': namespace,
            'deepagents.sandbox.chat': 'c',
          },
        },
        { name: name.replace(/^\//, '') },
      );
      assert.ok(await client.containers.find(replacement.id));

      assert.deepStrictEqual(
        await outcomes(replaced),
        every('SandboxNotFoundError'),
      );
    } finally {
      await removeNamespace(namespace);
    }
  });

  it('closes a handle once and rejects its operations with an error that names the chat, leaving the container running', async () => {
    const namespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({ namespace, container });
    try {
      await using sibling = await environment.open(chat('closed-chat'));
      const handle = await environment.open(chat('closed-chat'));
      await handle.close();
      await handle.close();
      await handle[Symbol.asyncDispose]();
      const fromSibling = await sibling.run({ command: 'echo sibling' });
      assert.strictEqual(fromSibling.stdout, 'sibling\n');
      await sibling.close();

      const result = await outcomes(handle);
      assert.deepStrictEqual(
        result,
        every('Error: The sandbox handle of chat "closed-chat" is closed.'),
      );
      assert.strictEqual(await status(namespace, 'closed-chat'), 'running');

      await using reopened = await environment.open(chat('closed-chat'));
      const echo = await reopened.run({ command: 'echo reopened' });
      assert.strictEqual(echo.stdout, 'reopened\n');
    } finally {
      await removeNamespace(namespace);
    }
  });

  it('stops and deletes without ever starting the container, and resolves when there is none', async () => {
    const namespace = uniqueNamespace();
    await using starts = await testbed.directory();
    const environment = new DockerSandboxEnvironment({
      namespace,
      container,
      command: [
        'sh',
        '-c',
        'echo start >> /starts/log; exec tail -f /dev/null',
      ],
      volumes: () => [
        {
          type: 'bind',
          hostPath: starts.path,
          containerPath: '/starts',
          readOnly: false,
        },
      ],
    });
    const otherWorker = new DockerSandboxEnvironment({ namespace, container });
    try {
      await environment.stop(chat('c'));
      await environment.delete(chat('c'));

      await using running = await otherWorker.open(chat('running'));
      await environment.delete(chat('running'));
      assert.deepStrictEqual(await chatContainers(namespace, 'running'), []);

      const handle = await environment.open(chat('c'));
      await handle.close();
      await environment.stop(chat('c'));
      await environment.stop(chat('c'));
      assert.strictEqual(await status(namespace, 'c'), 'exited');

      await environment.delete(chat('c'));
      await environment.delete(chat('c'));
      await environment.stop(chat('c'));

      assert.deepStrictEqual(await chatContainers(namespace, 'c'), []);
      assert.strictEqual(await starts.readFile('log'), 'start\n');
    } finally {
      await removeNamespace(namespace);
    }
  });

  it('leaves no zombie process after an aborted command', async (t) => {
    const namespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({
      namespace,
      container,
    });
    try {
      await using sandbox = await environment.open(chat('c'));
      const controller = new AbortController();
      const command = Promise.resolve(
        sandbox.run({
          command: 'sleep 300 & sleep 300 & wait',
          abortSignal: controller.signal,
        }),
      );
      // The state of each sleep process: S while it runs, Z once it is a zombie.
      const sleeps = async () =>
        (
          await sandbox.run({
            command:
              'for f in /proc/[0-9]*/status; do n=; s=; while read -r k v _; do case $k in Name:) n=$v ;; State:) s=$v ;; esac; done < "$f" 2>/dev/null; [ "$n" = sleep ] && echo "$s"; done; true',
          })
        ).stdout;
      await waitFor(async () => assert.strictEqual(await sleeps(), 'S\nS\n'), {
        signal: t.signal,
      });
      controller.abort();
      await assert.rejects(command, { name: 'AbortError' });

      await waitFor(async () => assert.strictEqual(await sleeps(), ''), {
        signal: t.signal,
      });
    } finally {
      await removeNamespace(namespace);
    }
  });

  it('opens one container per chat that two handles share, found by its labels, kept when it stops and run by an init process', async () => {
    const namespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({ namespace, container });
    try {
      await using writer = await environment.open(chat('c'));
      await using reader = await environment.open(chat('c'));
      await writer.writeTextFile({ path: 'note.txt', content: 'shared' });

      assert.strictEqual(
        await reader.readTextFile({ path: 'note.txt' }),
        'shared',
      );
      const info = await (await chatContainer(namespace, 'c')).inspect();
      assert.deepStrictEqual(
        {
          autoRemove: info.HostConfig?.AutoRemove,
          init: info.HostConfig?.Init,
          namespace: info.Config?.Labels?.['deepagents.sandbox.namespace'],
          chat: info.Config?.Labels?.['deepagents.sandbox.chat'],
        },
        { autoRemove: false, init: true, namespace, chat: 'c' },
      );
    } finally {
      await removeNamespace(namespace);
    }
  });

  it('isolates chats from each other, and the same chat in another namespace', async () => {
    const namespace = uniqueNamespace();
    const otherNamespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({ namespace, container });
    const otherEnvironment = new DockerSandboxEnvironment({
      namespace: otherNamespace,
      container,
    });
    try {
      await using a = await environment.open(chat('a'));
      await using b = await environment.open(chat('b'));
      await using elsewhere = await otherEnvironment.open(chat('a'));
      await using otherUser = await environment.open({
        chatId: 'a',
        userId: 'user-2',
      });
      await a.writeTextFile({ path: 'note.txt', content: 'only a' });

      assert.deepStrictEqual(
        {
          b: await b.readTextFile({ path: 'note.txt' }),
          elsewhere: await elsewhere.readTextFile({ path: 'note.txt' }),
          otherUser: await otherUser.readTextFile({ path: 'note.txt' }),
        },
        { b: null, elsewhere: null, otherUser: 'only a' },
      );
      const ids = new Set(
        [
          ...(await chatContainers(namespace)),
          ...(await chatContainers(otherNamespace)),
        ].map(({ Id }) => Id),
      );
      assert.strictEqual(ids.size, 3);
    } finally {
      await removeNamespace(namespace);
      await removeNamespace(otherNamespace);
    }
  });

  it('starts a stopped container again with its files, through open and through resume, and stops it on SIGTERM through its init', async (t) => {
    const namespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({ namespace, container });
    try {
      await using held = await environment.open(chat('c'));
      await held.writeTextFile({ path: 'note.txt', content: 'kept' });

      const stopping = performance.now();
      await environment.stop(chat('c'));
      const stopTime = performance.now() - stopping;
      t.diagnostic(`stop took ${Math.round(stopTime)} ms`);
      const stopped = await (await chatContainer(namespace, 'c')).inspect();
      assert.deepStrictEqual(
        { status: stopped.State?.Status, exitCode: stopped.State?.ExitCode },
        { status: 'exited', exitCode: 143 },
        'the init passes SIGTERM on, so the engine never waits out its grace to kill',
      );
      await using reopened = await environment.open(chat('c'));
      assert.strictEqual(
        await reopened.readTextFile({ path: 'note.txt' }),
        'kept',
      );

      await environment.stop(chat('c'));
      await held.resume();
      assert.strictEqual(await status(namespace, 'c'), 'running');
      const read = await held.run({ command: 'cat note.txt' });
      assert.strictEqual(read.stdout, 'kept');
    } finally {
      await removeNamespace(namespace);
    }
  });

  it('starts a container that was created and never started', async () => {
    const namespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({ namespace, container });
    try {
      const first = await environment.open(chat('c'));
      await first.close();
      const original = await chatContainer(namespace, 'c');
      const { Name: name = '', Config } = await original.inspect();
      assert.notStrictEqual(name, '', 'the container has a name');
      await original.remove({ force: true });
      const client = await testbed.client();
      // Platform setup no operation exposes: a container created, never started.
      await client.containers.create(
        {
          Image: Config?.Image,
          Cmd: ['tail', '-f', '/dev/null'],
          Labels: Config?.Labels,
        },
        { name: name.replace(/^\//, '') },
      );
      assert.strictEqual(await status(namespace, 'c'), 'created');

      await using opened = await environment.open(chat('c'));
      const echo = await opened.run({ command: 'echo started' });
      assert.strictEqual(echo.stdout, 'started\n');
      assert.strictEqual(await status(namespace, 'c'), 'running');
    } finally {
      await removeNamespace(namespace);
    }
  });

  it('connects to no engine before the first open', async (t) => {
    await using directory = await temporaryFiles.directory('sandbox-env-');
    const socket = join(directory.path, 'engine.sock');
    let connections = 0;
    const engine = createServer((connection) => {
      connections++;
      connection.destroy();
    });
    await new Promise<void>((resolve) => void engine.listen(socket, resolve));
    try {
      const environment = new DockerSandboxEnvironment({
        namespace: uniqueNamespace(),
        container,
        environment: { DOCKER_HOST: `unix://${socket}` },
      });
      // The server accepts connections in the order they are made, so once it
      // served the probe it has counted each one the environment made.
      await using probe = connect(socket);
      probe.resume();
      await once(probe, 'close', { signal: t.signal });
      const beforeOpen = connections;
      assert.strictEqual(beforeOpen, 1, 'only the probe has connected');

      await assert.rejects(environment.open(chat('c')), {
        name: 'DockerNotAvailableError',
      });
      assert.ok(connections > beforeOpen, 'open connects to the engine');
    } finally {
      await new Promise((resolve) => void engine.close(resolve));
    }
  });

  it('unpauses a paused container, through open and through resume', async () => {
    const namespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({ namespace, container });
    try {
      await using held = await environment.open(chat('c'));

      await (await chatContainer(namespace, 'c')).pause();
      await using reopened = await environment.open(chat('c'));
      const fromOpen = await reopened.run({ command: 'echo open' });
      assert.deepStrictEqual(
        { exitCode: fromOpen.exitCode, stdout: fromOpen.stdout },
        { exitCode: 0, stdout: 'open\n' },
      );

      await (await chatContainer(namespace, 'c')).pause();
      await held.resume();
      const fromResume = await held.run({ command: 'echo resume' });
      assert.deepStrictEqual(
        { exitCode: fromResume.exitCode, stdout: fromResume.stdout },
        { exitCode: 0, stdout: 'resume\n' },
      );
    } finally {
      await removeNamespace(namespace);
    }
  });

  it('mounts the volumes the environment gives for each chat, and delete leaves the named volume', async () => {
    const namespace = uniqueNamespace();
    await using files = await testbed.directory();
    await files.mkdir('a');
    await files.mkdir('b');
    await using shared = await testbed.volume();
    const environment = new DockerSandboxEnvironment({
      namespace,
      container,
      volumes: ({ chatId }) => [
        {
          type: 'bind',
          hostPath: `${files.path}/${chatId}`,
          containerPath: '/chat',
          readOnly: false,
        },
        {
          type: 'volume',
          name: shared.name,
          containerPath: '/shared',
          readOnly: false,
        },
      ],
    });
    try {
      await using a = await environment.open(chat('a'));
      await using b = await environment.open(chat('b'));
      await a.writeTextFile({ path: '/chat/own.txt', content: 'of a' });
      await a.writeTextFile({ path: '/shared/all.txt', content: 'from a' });

      assert.deepStrictEqual(
        {
          host: await files.readFile('a/own.txt'),
          bOwn: await b.readTextFile({ path: '/chat/own.txt' }),
          bShared: await b.readTextFile({ path: '/shared/all.txt' }),
        },
        { host: 'of a', bOwn: null, bShared: 'from a' },
      );

      await environment.delete(chat('a'));
      await environment.delete(chat('b'));
      const volume = await (await testbed.client()).volumes.find(shared.name);
      assert.strictEqual(volume?.name, shared.name);
    } finally {
      await removeNamespace(namespace);
    }
  });

  it('runs readiness on every open, and a failed readiness rejects the open and leaves the container', async () => {
    const namespace = uniqueNamespace();
    const ready: string[] = [];
    let fail = false;
    const environment = new DockerSandboxEnvironment({
      namespace,
      container,
      readiness: async (sandbox) => {
        const { stdout } = await sandbox.run({ command: 'echo ready' });
        ready.push(stdout);
        if (fail) throw new Error('not ready');
      },
    });
    try {
      await using first = await environment.open(chat('c'));
      await using second = await environment.open(chat('c'));
      fail = true;
      await assert.rejects(environment.open(chat('c')), /not ready/);

      assert.deepStrictEqual(ready, ['ready\n', 'ready\n', 'ready\n']);
      assert.strictEqual(await status(namespace, 'c'), 'running');
      const after = await second.run({ command: 'echo after' });
      assert.strictEqual(after.stdout, 'after\n');
    } finally {
      await removeNamespace(namespace);
    }
  });

  it('makes one container for concurrent opens of a chat', async () => {
    const namespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({ namespace, container });
    const otherWorker = new DockerSandboxEnvironment({ namespace, container });
    const handles: ChatSandbox[] = [];
    try {
      handles.push(
        ...(await Promise.all([
          environment.open(chat('c')),
          environment.open(chat('c')),
          otherWorker.open(chat('c')),
        ])),
      );
      const first = handles.at(0);
      assert.ok(first);
      await first.writeTextFile({ path: 'note.txt', content: 'one' });

      assert.deepStrictEqual(
        await Promise.all(
          handles
            .slice(1)
            .map((handle) => handle.readTextFile({ path: 'note.txt' })),
        ),
        ['one', 'one'],
      );
      assert.strictEqual((await chatContainers(namespace, 'c')).length, 1);
    } finally {
      for (const handle of handles) await handle.close();
      await removeNamespace(namespace);
    }
  });

  it('rejects resume with SandboxNotFoundError and creates no container, for a chat never opened and for a deleted one', async () => {
    const namespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({ namespace, container });
    try {
      await assert.rejects(environment.resume(chat('never')), {
        name: 'SandboxNotFoundError',
      });
      assert.deepStrictEqual(await chatContainers(namespace), []);

      const opened = await environment.open(chat('deleted'));
      await opened.close();
      await environment.delete(chat('deleted'));
      await assert.rejects(environment.resume(chat('deleted')), {
        name: 'SandboxNotFoundError',
      });
      assert.deepStrictEqual(await chatContainers(namespace), []);
    } finally {
      await removeNamespace(namespace);
    }
  });

  it("resumes from another environment the chat's running container, which keeps running when either handle closes", async () => {
    const namespace = uniqueNamespace();
    const thisWorker = new DockerSandboxEnvironment({ namespace, container });
    const otherWorker = new DockerSandboxEnvironment({ namespace, container });
    try {
      await using opened = await thisWorker.open(chat('c'));
      await opened.writeTextFile({ path: 'note.txt', content: 'written' });

      const resumed = await otherWorker.resume(chat('c'));
      assert.strictEqual(
        await resumed.readTextFile({ path: 'note.txt' }),
        'written',
      );
      await resumed.close();

      assert.strictEqual(await status(namespace, 'c'), 'running');
      const after = await opened.run({ command: 'echo after' });
      assert.strictEqual(after.stdout, 'after\n');
      assert.strictEqual((await chatContainers(namespace, 'c')).length, 1);
    } finally {
      await removeNamespace(namespace);
    }
  });

  it('starts a stopped container and unpauses a paused one through resume from a new environment, with its files', async () => {
    const namespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({ namespace, container });
    try {
      const opened = await environment.open(chat('c'));
      await opened.writeTextFile({ path: 'note.txt', content: 'kept' });
      await opened.close();

      await environment.stop(chat('c'));
      assert.strictEqual(await status(namespace, 'c'), 'exited');
      await using started = await new DockerSandboxEnvironment({
        namespace,
        container,
      }).resume(chat('c'));
      assert.deepStrictEqual(
        {
          status: await status(namespace, 'c'),
          note: await started.readTextFile({ path: 'note.txt' }),
        },
        { status: 'running', note: 'kept' },
      );

      await (await chatContainer(namespace, 'c')).pause();
      await using unpaused = await new DockerSandboxEnvironment({
        namespace,
        container,
      }).resume(chat('c'));
      const echo = await unpaused.run({ command: 'echo unpaused' });
      assert.deepStrictEqual(
        { exitCode: echo.exitCode, stdout: echo.stdout },
        { exitCode: 0, stdout: 'unpaused\n' },
      );
    } finally {
      await removeNamespace(namespace);
    }
  });

  it('runs readiness on resume, and a failed readiness rejects the resume and leaves the container', async () => {
    const namespace = uniqueNamespace();
    const ready: string[] = [];
    let fail = false;
    const environment = new DockerSandboxEnvironment({
      namespace,
      container,
      readiness: async (sandbox) => {
        const { stdout } = await sandbox.run({ command: 'echo ready' });
        ready.push(stdout);
        if (fail) throw new Error('not ready');
      },
    });
    try {
      await using opened = await environment.open(chat('c'));
      await using resumed = await environment.resume(chat('c'));
      fail = true;
      await assert.rejects(environment.resume(chat('c')), /not ready/);

      assert.deepStrictEqual(ready, ['ready\n', 'ready\n', 'ready\n']);
      assert.strictEqual(await status(namespace, 'c'), 'running');
      const after = await resumed.run({ command: 'echo after' });
      assert.strictEqual(after.stdout, 'after\n');
    } finally {
      await removeNamespace(namespace);
    }
  });

  it('reads, writes and stats the files of a stopped chat container without starting it, and the next open finds what it wrote', async () => {
    const namespace = uniqueNamespace();
    await using starts = await testbed.directory();
    const environment = new DockerSandboxEnvironment({
      namespace,
      container,
      command: [
        'sh',
        '-c',
        'echo start >> /starts/log; exec tail -f /dev/null',
      ],
      volumes: () => [
        {
          type: 'bind',
          hostPath: starts.path,
          containerPath: '/starts',
          readOnly: false,
        },
      ],
    });
    try {
      const opened = await environment.open(chat('c'));
      await opened.writeTextFile({ path: 'kept.txt', content: 'kept' });
      await opened.close();
      await environment.stop(chat('c'));
      const before = await (await chatContainer(namespace, 'c')).inspect();

      const files = await environment.files(chat('c'));
      const kept = await files.readBinaryFile({ path: 'kept.txt' });
      await files.writeBinaryFile({
        path: 'uploads/new/pixel.bin',
        content: new Uint8Array([1, 2, 3]),
      });
      const written = await files.readBinaryFile({
        path: '/workspace/uploads/new/pixel.bin',
      });
      const stats = await Promise.all(
        ['kept.txt', 'uploads/new', 'missing.txt'].map((path) =>
          files.stat({ path }),
        ),
      );
      const missing = await files.readBinaryFile({ path: 'missing.txt' });
      await files[Symbol.asyncDispose]();
      const after = await (await chatContainer(namespace, 'c')).inspect();

      assert.deepStrictEqual(
        {
          kept: kept && new TextDecoder().decode(kept),
          written: written && [...written],
          kinds: stats.map((stat) => stat?.type ?? null),
          keptSize: stats[0]?.size,
          missing,
        },
        {
          kept: 'kept',
          written: [1, 2, 3],
          kinds: ['file', 'directory', null],
          keptSize: 4,
          missing: null,
        },
      );
      assert.deepStrictEqual(
        { status: after.State?.Status, startedAt: after.State?.StartedAt },
        { status: 'exited', startedAt: before.State?.StartedAt },
      );
      assert.strictEqual(await starts.readFile('log'), 'start\n');
      await assert.rejects(
        Promise.resolve(files.readBinaryFile({ path: 'kept.txt' })),
        /is closed/,
      );

      await using reopened = await environment.open(chat('c'));
      const read = await reopened.run({
        command: 'od -An -tu1 uploads/new/pixel.bin',
      });
      assert.deepStrictEqual(read.stdout.trim().split(/\s+/), ['1', '2', '3']);
    } finally {
      await removeNamespace(namespace);
    }
  });

  it('rejects files of a chat that has no container with SandboxNotFoundError and creates none', async () => {
    const namespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({ namespace, container });
    try {
      await assert.rejects(environment.files(chat('c')), SandboxNotFoundError);

      assert.deepStrictEqual(await chatContainers(namespace), []);
    } finally {
      await removeNamespace(namespace);
    }
  });

  it('create makes the container of a chat that has none without starting it, two creates at once make one, and the first open starts it with the files', async () => {
    const namespace = uniqueNamespace();
    await using starts = await testbed.directory();
    const environment = new DockerSandboxEnvironment({
      namespace,
      container,
      command: [
        'sh',
        '-c',
        'echo start >> /starts/log; exec tail -f /dev/null',
      ],
      volumes: () => [
        {
          type: 'bind',
          hostPath: starts.path,
          containerPath: '/starts',
          readOnly: false,
        },
      ],
    });
    try {
      await Promise.all([
        environment.create(chat('c')),
        environment.create(chat('c')),
      ]);
      const [first, second] = await Promise.all([
        environment.files(chat('c')),
        environment.files(chat('c')),
      ]);
      await first.writeBinaryFile({
        path: 'first.txt',
        content: new TextEncoder().encode('one'),
      });
      const seen = await second.readBinaryFile({ path: 'first.txt' });
      await first[Symbol.asyncDispose]();
      await second[Symbol.asyncDispose]();

      assert.strictEqual(seen && new TextDecoder().decode(seen), 'one');
      assert.strictEqual(await status(namespace, 'c'), 'created');
      assert.strictEqual((await chatContainers(namespace, 'c')).length, 1);
      await assert.rejects(starts.readFile('log'), { code: 'ENOENT' });

      await using opened = await environment.open(chat('c'));
      const read = await opened.run({ command: 'cat first.txt' });
      assert.strictEqual(read.stdout, 'one');
      assert.strictEqual(await status(namespace, 'c'), 'running');
      assert.strictEqual(await starts.readFile('log'), 'start\n');
    } finally {
      await removeNamespace(namespace);
    }
  });

  it('rejects with SandboxNotRunningError a path only a command reaches, a tmpfs mount or a kernel filesystem, while the container does not run, and leaves it stopped', async () => {
    const namespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({
      namespace,
      container: { ...container, HostConfig: { Tmpfs: { '/scratch': '' } } },
    });
    try {
      const opened = await environment.open(chat('c'));
      await opened.writeTextFile({ path: '/scratch/note.txt', content: 'x' });
      await opened.close();
      await environment.stop(chat('c'));

      await using files = await environment.files(chat('c'));
      const outcomes = await Promise.allSettled([
        files.writeBinaryFile({
          path: '/scratch/upload.bin',
          content: new Uint8Array([1]),
        }),
        files.readBinaryFile({ path: '/scratch/note.txt' }),
        files.stat({ path: '/proc/1/status' }),
      ]);

      assert.deepStrictEqual(
        outcomes.map((outcome) =>
          outcome.status === 'rejected' && Error.isError(outcome.reason)
            ? outcome.reason.name
            : outcome.status,
        ),
        [
          'SandboxNotRunningError',
          'SandboxNotRunningError',
          'SandboxNotRunningError',
        ],
      );
      assert.ok(
        outcomes.every(
          (outcome) =>
            outcome.status === 'rejected' &&
            outcome.reason instanceof SandboxNotRunningError,
        ),
      );
      assert.strictEqual(await status(namespace, 'c'), 'exited');
    } finally {
      await removeNamespace(namespace);
    }
  });
});
