import { untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { waitFor } from '@zukhruf/testing/async';
import spawn from 'nano-spawn';
import assert from 'node:assert';
import { spawn as spawnChild } from 'node:child_process';
import { hash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { type ChatSandbox, type SandboxContext } from '@deepagents/sandbox';
import { MicrosandboxSandboxEnvironment } from '@deepagents/sandbox/microsandbox';

import {
  every,
  outcomes,
} from '../src/testing/chat-sandbox-outcomes.fixture.ts';
import { isMicrosandboxUsable } from '../src/testing/microsandbox.fixture.ts';

const temporaryFiles = new TemporaryFiles();

function chat(chatId: string): SandboxContext {
  return { chatId, userId: 'user-1' };
}

function uniqueNamespace(): string {
  return `test-${randomUUID()}`;
}

/** The VMs that carry the namespace's labels, and the chat's when given. */
async function chatVms(namespace: string, chatId?: string) {
  const { Sandbox } = await import('microsandbox');
  const page = await Sandbox.listWith((list) =>
    list.labels({
      'deepagents.sandbox.namespace': namespace,
      ...(chatId === undefined ? {} : { 'deepagents.sandbox.chat': chatId }),
    }),
  );
  return page.sandboxes;
}

/** The one VM of the chat, found by its labels. */
async function chatVm(namespace: string, chatId: string) {
  const vms = await chatVms(namespace, chatId);
  const vm = vms.at(0);
  assert.ok(vm, `chat "${chatId}" must have a VM`);
  assert.deepStrictEqual(
    vms.slice(1).map(({ name }) => name),
    [],
    `chat "${chatId}" has one VM`,
  );
  return vm;
}

async function status(namespace: string, chatId: string) {
  return (await chatVm(namespace, chatId)).status;
}

/** Suspends the chat's VM, which then answers no request to shut down. */
async function suspend(namespace: string, chatId: string): Promise<void> {
  const { name } = await chatVm(namespace, chatId);
  const { stdout: pid } = await spawn('pgrep', [
    '-f',
    `machine --name ${name}`,
  ]);
  process.kill(Number(pid), 'SIGSTOP');
}

/** Destroys every VM of the test's namespace, by its label. */
async function removeNamespace(namespace: string): Promise<void> {
  const { SandboxNotFoundError: Gone } = await import('microsandbox');
  for (const vm of await chatVms(namespace)) {
    await vm.destroy({ force: true }).catch((error: unknown) => {
      if (!(error instanceof Gone)) throw error;
    });
  }
}

const usable = await isMicrosandboxUsable();

describe('MicrosandboxSandboxEnvironment', () => {
  if (!usable) {
    console.log(
      'Skipping microsandbox environment tests: runtime unavailable (requires the microsandbox package and Apple silicon or Linux with KVM)',
    );
  }

  describe('a chat handle', { skip: !usable }, () => {
    it('closes once and rejects its operations with an error that names the chat, leaving the VM running', async () => {
      const namespace = uniqueNamespace();
      const environment = new MicrosandboxSandboxEnvironment({ namespace });
      try {
        await using sibling = await environment.open(chat('closed-chat'));
        const handle = await environment.open(chat('closed-chat'));
        await handle.close();
        await handle.close();
        await handle[Symbol.asyncDispose]();

        assert.deepStrictEqual(
          await outcomes(handle),
          every('Error: The sandbox handle of chat "closed-chat" is closed.'),
        );
        const fromSibling = await sibling.run({ command: 'echo sibling' });
        assert.strictEqual(fromSibling.stdout, 'sibling\n');
        assert.strictEqual(await status(namespace, 'closed-chat'), 'running');
      } finally {
        await removeNamespace(namespace);
      }
    });

    it('rejects every operation with SandboxNotFoundError once its chat is deleted, also after the chat is opened again', async () => {
      const namespace = uniqueNamespace();
      const environment = new MicrosandboxSandboxEnvironment({ namespace });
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

    it('rejects every operation, resume included, with SandboxNotFoundError when another VM took its name, instead of running in it', async () => {
      const namespace = uniqueNamespace();
      const environment = new MicrosandboxSandboxEnvironment({ namespace });
      try {
        await using held = await environment.open(chat('c'));
        await held.writeTextFile({ path: 'held.txt', content: 'held' });
        const original = await chatVm(namespace, 'c');
        await original.destroy();
        // Platform setup no operation exposes: another VM takes the name.
        const { Sandbox } = await import('microsandbox');
        const replacement = await Sandbox.builder(original.name)
          .image('bash:5.3-alpine3.24')
          .ephemeral(false)
          .detached(true)
          .labels({
            'deepagents.sandbox.namespace': namespace,
            'deepagents.sandbox.chat': 'c',
          })
          .connectOrCreate();
        await replacement.detach();

        assert.deepStrictEqual(
          await outcomes(held),
          every('SandboxNotFoundError'),
        );
        await using reopened = await environment.open(chat('c'));
        assert.deepStrictEqual(
          {
            held: await reopened.readTextFile({ path: 'held.txt' }),
            note: await reopened.readTextFile({ path: 'note.txt' }),
          },
          { held: null, note: null },
          'no operation of the stale handle reached the replacement',
        );
      } finally {
        await removeNamespace(namespace);
      }
    });

    it("keeps the chat's VM running under another handle's command when the handle that created it closes", async (t) => {
      const namespace = uniqueNamespace();
      const thisWorker = new MicrosandboxSandboxEnvironment({ namespace });
      const otherWorker = new MicrosandboxSandboxEnvironment({ namespace });
      try {
        const creator = await thisWorker.open(chat('c'));
        await using sibling = await thisWorker.open(chat('c'));
        await using other = await otherWorker.open(chat('c'));

        const commands = [sibling, other].map((sandbox, index) =>
          sandbox.run({
            command: `touch started-${index}; sleep 2; echo done`,
          }),
        );
        await waitFor(
          async () =>
            assert.deepStrictEqual(
              await Promise.all(
                ['started-0', 'started-1'].map(async (path) =>
                  Boolean(await creator.stat({ path })),
                ),
              ),
              [true, true],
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
      } finally {
        await removeNamespace(namespace);
      }
    });

    it('starts a VM stopped outside again with its files, through resume', async () => {
      const namespace = uniqueNamespace();
      const environment = new MicrosandboxSandboxEnvironment({ namespace });
      try {
        await using held = await environment.open(chat('c'));
        await held.writeTextFile({ path: 'note.txt', content: 'kept' });
        await environment.stop(chat('c'));
        assert.strictEqual(await status(namespace, 'c'), 'stopped');

        await held.resume();
        assert.strictEqual(await status(namespace, 'c'), 'running');
        const read = await held.run({ command: 'cat note.txt' });
        assert.strictEqual(read.stdout, 'kept');
        await held.resume();
      } finally {
        await removeNamespace(namespace);
      }
    });
  });

  describe('the environment', { skip: !usable }, () => {
    it('opens one VM per chat that two handles share, found by its labels', async () => {
      const namespace = uniqueNamespace();
      const environment = new MicrosandboxSandboxEnvironment({ namespace });
      try {
        await using writer = await environment.open(chat('c'));
        await using reader = await environment.open(chat('c'));
        await writer.writeTextFile({ path: 'note.txt', content: 'shared' });

        assert.strictEqual(
          await reader.readTextFile({ path: 'note.txt' }),
          'shared',
        );
        const vm = await chatVm(namespace, 'c');
        assert.strictEqual(vm.status, 'running');
      } finally {
        await removeNamespace(namespace);
      }
    });

    it('isolates chats from each other, and the same chat in another namespace', async () => {
      const namespace = uniqueNamespace();
      const otherNamespace = uniqueNamespace();
      const environment = new MicrosandboxSandboxEnvironment({ namespace });
      const otherEnvironment = new MicrosandboxSandboxEnvironment({
        namespace: otherNamespace,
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
            ...(await chatVms(namespace)),
            ...(await chatVms(otherNamespace)),
          ].map(({ id }) => id),
        );
        assert.strictEqual(ids.size, 3);
      } finally {
        await removeNamespace(namespace);
        await removeNamespace(otherNamespace);
      }
    });

    it('stops the VM and keeps its files, so the next open starts it with them', async () => {
      const namespace = uniqueNamespace();
      const environment = new MicrosandboxSandboxEnvironment({ namespace });
      try {
        const first = await environment.open(chat('c'));
        await first.writeTextFile({ path: 'note.txt', content: 'kept' });
        await first.close();

        await environment.stop(chat('c'));
        assert.strictEqual(await status(namespace, 'c'), 'stopped');
        await environment.stop(chat('c'));

        await using reopened = await environment.open(chat('c'));
        assert.strictEqual(
          await reopened.readTextFile({ path: 'note.txt' }),
          'kept',
        );
        assert.strictEqual(await status(namespace, 'c'), 'running');
      } finally {
        await removeNamespace(namespace);
      }
    });

    it('resolves a stop of a stopped VM while the worker that opened it has not reaped its process', async (t) => {
      const namespace = uniqueNamespace();
      const environment = new MicrosandboxSandboxEnvironment({ namespace });
      const program = `
        const { MicrosandboxSandboxEnvironment } = await import('@deepagents/sandbox/microsandbox');
        const environment = new MicrosandboxSandboxEnvironment({ namespace: process.env.NAMESPACE });
        await environment.open({ chatId: 'c', userId: 'user-1' });
        process.send('opened');
        process.on('message', () => {});
      `;
      const worker = spawnChild(
        process.execPath,
        ['--no-warnings', '--input-type=module', '--eval', program],
        {
          cwd: import.meta.dirname,
          env: { ...process.env, NAMESPACE: namespace },
          stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        },
      );
      const exited = once(worker, 'exit');
      try {
        await Promise.race([
          once(worker, 'message', { signal: t.signal }),
          exited.then(([code]: Array<number | null>) =>
            assert.fail(
              `the worker ended before it opened the VM, with exit code ${String(code)}`,
            ),
          ),
        ]);
        // A suspended parent reaps no child, so the VM's process stays a zombie
        // after the first stop, as it does for a moment under load.
        worker.kill('SIGSTOP');
        await environment.stop(chat('c'));
        assert.strictEqual(await status(namespace, 'c'), 'stopped');

        await environment.stop(chat('c'));

        assert.strictEqual(await status(namespace, 'c'), 'stopped');
      } finally {
        worker.kill('SIGKILL');
        await exited;
        await removeNamespace(namespace);
      }
    });

    it('resolves a stop of a crashed VM whose process is not reaped', async () => {
      const namespace = uniqueNamespace();
      const environment = new MicrosandboxSandboxEnvironment({ namespace });
      try {
        await (await environment.open(chat('c'))).close();
        const vm = await chatVm(namespace, 'c');
        const { stdout: pid } = await spawn('pgrep', [
          '-f',
          `machine --name ${vm.name}`,
        ]);
        process.kill(Number(pid), 'SIGKILL');
        await vm.waitForStatus('crashed');

        await environment.stop(chat('c'));

        assert.strictEqual(await status(namespace, 'c'), 'crashed');
      } finally {
        await removeNamespace(namespace);
      }
    });

    it('rejects a stop that is refused permission while the VM runs on', async () => {
      const namespace = uniqueNamespace();
      const environment = new MicrosandboxSandboxEnvironment({ namespace });
      try {
        await (await environment.open(chat('c'))).close();
        const { name } = await chatVm(namespace, 'c');
        // The SDK's stop opens this lock of the VM first, so an unreadable one
        // refuses it with the error that an unreaped process gives.
        const lock = join(
          process.env.MSB_HOME ?? join(homedir(), '.microsandbox'),
          'run/creation-locks',
          `${hash('sha256', name).slice(0, 32)}.lock`,
        );
        await chmod(lock, 0o000);
        try {
          await assert.rejects(environment.stop(chat('c')), {
            name: 'IoError',
            message: 'io error: Permission denied (os error 13)',
          });
          assert.strictEqual(await status(namespace, 'c'), 'running');
        } finally {
          await chmod(lock, 0o600);
        }
      } finally {
        await removeNamespace(namespace);
      }
    });

    it('keeps the VM and its files across a stop when configure marks it ephemeral', async () => {
      const namespace = uniqueNamespace();
      const environment = new MicrosandboxSandboxEnvironment({
        namespace,
        configure: (builder) => builder.ephemeral(true).detached(false),
      });
      try {
        const first = await environment.open(chat('c'));
        await first.writeTextFile({ path: 'note.txt', content: 'kept' });
        await first.close();
        await environment.stop(chat('c'));
        assert.strictEqual(await status(namespace, 'c'), 'stopped');

        await using reopened = await environment.open(chat('c'));
        assert.strictEqual(
          await reopened.readTextFile({ path: 'note.txt' }),
          'kept',
        );
      } finally {
        await removeNamespace(namespace);
      }
    });

    it('keeps commands and relative paths in its own workdir when it opens a VM created with another', async () => {
      const namespace = uniqueNamespace();
      const creator = new MicrosandboxSandboxEnvironment({
        namespace,
        workdir: '/srv/first',
      });
      const environment = new MicrosandboxSandboxEnvironment({
        namespace,
        workdir: '/srv/second',
      });
      try {
        await (await creator.open(chat('c'))).close();
        await creator.stop(chat('c'));

        await using sandbox = await environment.open(chat('c'));
        await sandbox.writeTextFile({ path: 'here.txt', content: 'here' });
        const result = await sandbox.run({ command: 'pwd; cat here.txt' });

        assert.deepStrictEqual(result, {
          stdout: '/srv/second\nhere',
          stderr: '',
          exitCode: 0,
        });
      } finally {
        await removeNamespace(namespace);
      }
    });

    it('stops and deletes without ever starting the VM, and resolves when there is none', async () => {
      const namespace = uniqueNamespace();
      await using mounted = await temporaryFiles.directory('msb-env-');
      const environment = new MicrosandboxSandboxEnvironment({
        namespace,
        volumes: () => [
          {
            type: 'bind',
            hostPath: mounted.path,
            containerPath: '/mounted',
            readOnly: false,
          },
        ],
      });
      try {
        await environment.stop(chat('c'));
        await environment.delete(chat('c'));

        const handle = await environment.open(chat('c'));
        await handle.close();
        await environment.stop(chat('c'));
        // A stopped VM whose bind mount is gone fails to boot, so any start
        // that stop or delete made would reject.
        await mounted.cleanup();

        await environment.stop(chat('c'));
        assert.strictEqual(await status(namespace, 'c'), 'stopped');
        await environment.delete(chat('c'));
        await environment.delete(chat('c'));
        await environment.stop(chat('c'));

        assert.deepStrictEqual(await chatVms(namespace, 'c'), []);
      } finally {
        await removeNamespace(namespace);
      }
    });

    it('deletes a running VM', async () => {
      const namespace = uniqueNamespace();
      const environment = new MicrosandboxSandboxEnvironment({ namespace });
      const otherWorker = new MicrosandboxSandboxEnvironment({ namespace });
      try {
        await using running = await otherWorker.open(chat('c'));
        await environment.delete(chat('c'));
        assert.deepStrictEqual(await chatVms(namespace, 'c'), []);
      } finally {
        await removeNamespace(namespace);
      }
    });

    it('kills a VM that does not shut down when it is stopped, and keeps a file that the guest synced', async (t) => {
      const namespace = uniqueNamespace();
      const environment = new MicrosandboxSandboxEnvironment({ namespace });
      try {
        const opened = await environment.open(chat('c'));
        await opened.run({ command: 'echo kept > note.txt && sync' });
        await opened.close();
        await suspend(namespace, 'c');

        await untilAborted(environment.stop(chat('c')), t.signal);

        assert.strictEqual(await status(namespace, 'c'), 'stopped');
        await using resumed = await environment.resume(chat('c'));
        assert.strictEqual(
          await resumed.readTextFile({ path: 'note.txt' }),
          'kept\n',
        );
      } finally {
        await removeNamespace(namespace);
      }
    });

    it('kills and removes a VM that does not shut down when its chat is deleted', async (t) => {
      const namespace = uniqueNamespace();
      const environment = new MicrosandboxSandboxEnvironment({ namespace });
      try {
        await (await environment.open(chat('c'))).close();
        await suspend(namespace, 'c');

        await untilAborted(environment.delete(chat('c')), t.signal);

        assert.deepStrictEqual(await chatVms(namespace, 'c'), []);
      } finally {
        await removeNamespace(namespace);
      }
    });

    it('makes one VM for concurrent opens of a chat', async () => {
      const namespace = uniqueNamespace();
      const environment = new MicrosandboxSandboxEnvironment({ namespace });
      const otherWorker = new MicrosandboxSandboxEnvironment({ namespace });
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
        await chatVm(namespace, 'c');
      } finally {
        for (const handle of handles) await handle.close();
        await removeNamespace(namespace);
      }
    });

    it('keeps the VM running with its files after the process that opened it exits', async () => {
      const namespace = uniqueNamespace();
      const program = `
        const { MicrosandboxSandboxEnvironment } = await import('@deepagents/sandbox/microsandbox');
        const environment = new MicrosandboxSandboxEnvironment({ namespace: process.env.NAMESPACE });
        const sandbox = await environment.open({ chatId: 'c', userId: 'user-1' });
        await sandbox.writeTextFile({ path: 'note.txt', content: 'from the worker' });
        process.exit(0);
      `;
      try {
        await spawn(
          process.execPath,
          ['--no-warnings', '--input-type=module', '--eval', program],
          {
            cwd: import.meta.dirname,
            env: { ...process.env, NAMESPACE: namespace },
          },
        );

        assert.strictEqual(await status(namespace, 'c'), 'running');
        const environment = new MicrosandboxSandboxEnvironment({ namespace });
        await using reopened = await environment.open(chat('c'));
        assert.strictEqual(
          await reopened.readTextFile({ path: 'note.txt' }),
          'from the worker',
        );
      } finally {
        await removeNamespace(namespace);
      }
    });

    it('mounts the volumes the environment gives for each chat', async () => {
      const namespace = uniqueNamespace();
      const { Volume } = await import('microsandbox');
      await using files = await temporaryFiles.directory('msb-env-');
      const shared = `test-${randomUUID()}`;
      await Volume.builder(shared).create();
      const environment = new MicrosandboxSandboxEnvironment({
        namespace,
        volumes: ({ chatId }) => [
          {
            type: 'bind',
            hostPath: `${files.path}/${chatId}`,
            containerPath: '/chat',
            readOnly: false,
          },
          {
            type: 'volume',
            name: shared,
            containerPath: '/shared',
            readOnly: false,
          },
          {
            type: 'bind',
            hostPath: files.path,
            containerPath: '/readonly',
          },
        ],
      });
      try {
        await mkdir(`${files.path}/a`);
        await mkdir(`${files.path}/b`);
        await using a = await environment.open(chat('a'));
        await using b = await environment.open(chat('b'));
        await a.writeTextFile({ path: '/chat/own.txt', content: 'of a' });
        await a.writeTextFile({ path: '/shared/all.txt', content: 'from a' });
        const readOnly = await a.run({ command: 'touch /readonly/x' });

        assert.deepStrictEqual(
          {
            host: await readFile(`${files.path}/a/own.txt`, 'utf8'),
            bOwn: await b.readTextFile({ path: '/chat/own.txt' }),
            bShared: await b.readTextFile({ path: '/shared/all.txt' }),
            readOnly: {
              refused: /Read-only file system/.test(readOnly.stderr),
              written: existsSync(`${files.path}/x`),
            },
          },
          {
            host: 'of a',
            bOwn: null,
            bShared: 'from a',
            readOnly: { refused: true, written: false },
          },
        );
      } finally {
        await removeNamespace(namespace);
        await Volume.remove(shared);
      }
    });

    it('rejects an open whose image has no Bash, naming the cause', async () => {
      const namespace = uniqueNamespace();
      const environment = new MicrosandboxSandboxEnvironment({
        namespace,
        image: 'alpine',
      });
      try {
        await assert.rejects(environment.open(chat('c')), {
          name: 'MicrosandboxCreationError',
          message: /Bash is required/,
        });
      } finally {
        await removeNamespace(namespace);
      }
    });

    it('runs readiness on every open, and a failed readiness rejects the open and leaves the VM', async () => {
      const namespace = uniqueNamespace();
      const ready: string[] = [];
      let fail = false;
      const environment = new MicrosandboxSandboxEnvironment({
        namespace,
        readiness: async (sandbox) => {
          const { stdout } = await sandbox.run({ command: 'echo ready' });
          ready.push(stdout);
          if (fail) throw new Error('not ready');
        },
      });
      try {
        await using first = await environment.open(chat('c'));
        fail = true;
        await assert.rejects(environment.open(chat('c')), /not ready/);

        assert.deepStrictEqual(ready, ['ready\n', 'ready\n']);
        assert.strictEqual(await status(namespace, 'c'), 'running');
        const after = await first.run({ command: 'echo after' });
        assert.strictEqual(after.stdout, 'after\n');
      } finally {
        await removeNamespace(namespace);
      }
    });

    it('rejects resume with SandboxNotFoundError and creates no VM, for a chat never opened and for a deleted one', async () => {
      const namespace = uniqueNamespace();
      const environment = new MicrosandboxSandboxEnvironment({ namespace });
      try {
        await assert.rejects(environment.resume(chat('never')), {
          name: 'SandboxNotFoundError',
        });
        assert.deepStrictEqual(await chatVms(namespace), []);

        const opened = await environment.open(chat('deleted'));
        await opened.close();
        await environment.delete(chat('deleted'));
        await assert.rejects(environment.resume(chat('deleted')), {
          name: 'SandboxNotFoundError',
        });
        assert.deepStrictEqual(await chatVms(namespace), []);
      } finally {
        await removeNamespace(namespace);
      }
    });

    it("resumes from another environment the chat's running VM, and starts a stopped one with its files", async () => {
      const namespace = uniqueNamespace();
      const ready: string[] = [];
      const environment = new MicrosandboxSandboxEnvironment({ namespace });
      const otherWorker = new MicrosandboxSandboxEnvironment({
        namespace,
        readiness: async (sandbox) => {
          ready.push((await sandbox.run({ command: 'echo ready' })).stdout);
        },
      });
      try {
        await using opened = await environment.open(chat('c'));
        await opened.writeTextFile({ path: 'note.txt', content: 'kept' });

        const running = await otherWorker.resume(chat('c'));
        const fromRunning = await running.readTextFile({ path: 'note.txt' });
        await running.close();
        const after = await opened.run({ command: 'echo after' });

        await environment.stop(chat('c'));
        assert.strictEqual(await status(namespace, 'c'), 'stopped');
        await using started = await new MicrosandboxSandboxEnvironment({
          namespace,
        }).resume(chat('c'));

        assert.deepStrictEqual(
          {
            fromRunning,
            after: after.stdout,
            ready,
            fromStopped: await started.readTextFile({ path: 'note.txt' }),
            status: await status(namespace, 'c'),
            vms: (await chatVms(namespace)).length,
          },
          {
            fromRunning: 'kept',
            after: 'after\n',
            ready: ['ready\n'],
            fromStopped: 'kept',
            status: 'running',
            vms: 1,
          },
        );
      } finally {
        await removeNamespace(namespace);
      }
    });
  });
});
