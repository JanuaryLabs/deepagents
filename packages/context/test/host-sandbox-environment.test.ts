import { TemporaryFiles } from '@zukhruf/fs';
import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert';
import { existsSync } from 'node:fs';
import { readFile, symlink, writeFile } from 'node:fs/promises';

import {
  HostSandboxEnvironment,
  HostSandboxError,
  type HostSandboxer,
  type SandboxContext,
  mxc,
} from '@deepagents/context';

import { every, outcomes } from './helpers/chat-sandbox-outcomes.ts';
import { hostSandboxUnavailable } from './helpers/host-sandbox.ts';

const temporaryFiles = new TemporaryFiles();

function chat(chatId: string): SandboxContext {
  return { chatId, userId: 'user-1' };
}

interface Sandboxer {
  name: string;
  /** The sandboxer with no policy of its own. */
  plain: () => HostSandboxer;
  /** The sandboxer whose commands may also read, never write, `path`. */
  readOnly: (path: string) => HostSandboxer;
}

const sandboxers: Sandboxer[] = [
  {
    name: 'mxc',
    plain: () => mxc(),
    readOnly: (path) => mxc(() => ({ filesystem: { readonlyPaths: [path] } })),
  },
];

void describe.each(sandboxers, async ({ name, plain, readOnly }) =>
  describe(
    `HostSandboxEnvironment: ${name}`,
    { skip: await hostSandboxUnavailable(plain()) },
    () => {
      const environmentIn = (rootPath: string, namespace = 'app') =>
        new HostSandboxEnvironment({
          namespace,
          root: rootPath,
          sandbox: plain(),
        });

      it("works in its chat's folder under root, whose files outlive the handle that wrote them", async () => {
        await using root = await temporaryFiles.directory('host-env-');
        const environment = environmentIn(root.path);
        const first = await environment.open(chat('c'));
        const startsIn = (await first.run({ command: 'pwd' })).stdout;
        await first.run({ command: 'echo kept > notes.txt' });
        await first.close();

        await using second = await environment.open(chat('c'));

        assert.deepStrictEqual(
          {
            underRoot: second.defaultWorkingDirectory.startsWith(
              `${root.path}/`,
            ),
            startsIn,
            notes: await second.readTextFile({ path: 'notes.txt' }),
          },
          {
            underRoot: true,
            startsIn: `${second.defaultWorkingDirectory}\n`,
            notes: 'kept\n',
          },
        );
      });

      it('isolates chats from each other, and the same chat in another namespace', async () => {
        await using root = await temporaryFiles.directory('host-env-');
        const app = environmentIn(root.path);
        const other = environmentIn(root.path, 'other');
        await using a = await app.open(chat('a'));
        await using b = await app.open(chat('b'));
        await using otherA = await other.open(chat('a'));

        await a.writeTextFile({ path: 'whose.txt', content: 'a' });

        assert.deepStrictEqual(
          [
            await b.readTextFile({ path: 'whose.txt' }),
            await otherA.readTextFile({ path: 'whose.txt' }),
            (
              await b.run({
                command: `cat ${a.defaultWorkingDirectory}/whose.txt`,
              })
            ).exitCode === 0,
          ],
          [null, null, false],
        );
      });

      it('gives concurrent opens of a chat one folder', async () => {
        await using root = await temporaryFiles.directory('host-env-');
        const environment = environmentIn(root.path);
        const [first, second] = await Promise.all([
          environment.open(chat('c')),
          environment.open(chat('c')),
        ]);
        await using held = first;
        await using alsoHeld = second;

        await held.writeTextFile({ path: 'shared.txt', content: 'one' });

        assert.equal(
          await alsoHeld.readTextFile({ path: 'shared.txt' }),
          'one',
        );
        assert.equal(
          alsoHeld.defaultWorkingDirectory,
          held.defaultWorkingDirectory,
        );
      });

      it('rejects every operation with SandboxNotFoundError once its chat is deleted, also after the chat is opened again', async () => {
        await using root = await temporaryFiles.directory('host-env-');
        const environment = environmentIn(root.path);
        await using stale = await environment.open(chat('c'));
        const folder = stale.defaultWorkingDirectory;

        await environment.delete(chat('c'));
        const afterDelete = await outcomes(stale);
        await using fresh = await environment.open(chat('c'));

        assert.deepStrictEqual(
          {
            afterDelete,
            afterReopen: await outcomes(stale),
            fresh: await outcomes(fresh),
            freshFolder: fresh.defaultWorkingDirectory === folder,
          },
          {
            afterDelete: every('SandboxNotFoundError'),
            afterReopen: every('SandboxNotFoundError'),
            fresh: every('resolved'),
            freshFolder: true,
          },
        );
      });

      it("deletes the chat's folder, and resolves when there is none", async () => {
        await using root = await temporaryFiles.directory('host-env-');
        const environment = environmentIn(root.path);
        await environment.delete(chat('never-opened'));
        const sandbox = await environment.open(chat('c'));
        await sandbox.writeTextFile({ path: 'gone.txt', content: 'x' });
        await sandbox.close();

        await environment.delete(chat('c'));

        assert.equal(existsSync(sandbox.defaultWorkingDirectory), false);
      });

      it('closes once, rejects its operations with an error that names the chat, and keeps the folder', async () => {
        await using root = await temporaryFiles.directory('host-env-');
        const environment = environmentIn(root.path);
        const sandbox = await environment.open(chat('c'));
        await sandbox.writeTextFile({ path: 'kept.txt', content: 'x' });

        await sandbox.close();
        await sandbox.close();

        await assert.rejects(
          Promise.resolve(sandbox.run({ command: 'true' })),
          {
            message: 'The sandbox handle of chat "c" is closed.',
          },
        );
        assert.equal(
          existsSync(`${sandbox.defaultWorkingDirectory}/kept.txt`),
          true,
        );
      });

      void it.each(
        [
          {
            call: 'read',
            path: 'an absolute path outside',
            at: (outside: string) => `${outside}/secret.txt`,
          },
          {
            call: 'read',
            path: "a '..' path out of the folder",
            at: () => '../../secret.txt',
          },
          {
            call: 'read',
            path: 'a link to a file outside',
            at: () => 'link.txt',
          },
          {
            call: 'read',
            path: 'a path through a link to a directory outside',
            at: () => 'out/secret.txt',
          },
          {
            call: 'write',
            path: 'a link to a file outside',
            at: () => 'link.txt',
          },
          {
            call: 'write',
            path: 'a new file through a link to a directory outside',
            at: () => 'out/new.txt',
          },
        ] as const,
        ({ call, path, at }) =>
          it(`refuses to ${call} ${path}, which its commands cannot reach either`, async () => {
            await using root = await temporaryFiles.directory('host-env-');
            await using outside = await temporaryFiles.directory(
              'host-outside-',
              {
                files: { 'secret.txt': 'host secret' },
              },
            );
            await using sandbox = await environmentIn(root.path).open(
              chat('c'),
            );
            await symlink(
              `${outside.path}/secret.txt`,
              `${sandbox.defaultWorkingDirectory}/link.txt`,
            );
            await symlink(
              outside.path,
              `${sandbox.defaultWorkingDirectory}/out`,
            );
            const target = at(outside.path);

            await assert.rejects(
              Promise.resolve(
                call === 'read'
                  ? sandbox.readTextFile({ path: target })
                  : sandbox.writeTextFile({ path: target, content: 'escape' }),
              ),
              HostSandboxError,
            );
            const command = await sandbox.run({
              command:
                call === 'read' ? `cat ${target}` : `echo escape > ${target}`,
            });
            assert.deepStrictEqual(
              {
                commandReached: command.exitCode === 0,
                secret: await readFile(`${outside.path}/secret.txt`, 'utf8'),
                newOutside: existsSync(`${outside.path}/new.txt`),
              },
              {
                commandReached: false,
                secret: 'host secret',
                newOutside: false,
              },
            );
          }),
      );

      it('lets the sandboxer open a read-only path to commands and reads, never to writes', async () => {
        await using root = await temporaryFiles.directory('host-env-');
        await using shared = await temporaryFiles.directory('host-shared-', {
          files: { 'guide.md': 'read me' },
        });
        const environment = new HostSandboxEnvironment({
          namespace: 'app',
          root: root.path,
          sandbox: readOnly(shared.path),
        });
        await using sandbox = await environment.open(chat('c'));

        const command = await sandbox.run({
          command: `cat ${shared.path}/guide.md`,
        });
        const fileCall = await sandbox.readTextFile({
          path: `${shared.path}/guide.md`,
        });

        assert.deepStrictEqual(
          { command: command.stdout, fileCall },
          { command: 'read me', fileCall: 'read me' },
        );
        await assert.rejects(
          Promise.resolve(
            sandbox.writeTextFile({
              path: `${shared.path}/guide.md`,
              content: 'x',
            }),
          ),
          HostSandboxError,
        );
      });

      it('runs readiness on every open, and a failed readiness rejects the open and keeps the folder', async () => {
        await using root = await temporaryFiles.directory('host-env-');
        const seen: string[] = [];
        let fail = false;
        const environment = new HostSandboxEnvironment({
          namespace: 'app',
          root: root.path,
          sandbox: plain(),
          readiness: async (sandbox) => {
            seen.push((await sandbox.run({ command: 'pwd' })).stdout.trimEnd());
            if (fail) throw new Error('not ready');
          },
        });
        const first = await environment.open(chat('c'));
        await first.writeTextFile({ path: 'kept.txt', content: 'x' });
        await first.close();

        fail = true;
        await assert.rejects(environment.open(chat('c')), {
          message: 'not ready',
        });

        assert.deepStrictEqual(
          {
            seen,
            kept: existsSync(`${first.defaultWorkingDirectory}/kept.txt`),
          },
          {
            seen: [
              first.defaultWorkingDirectory,
              first.defaultWorkingDirectory,
            ],
            kept: true,
          },
        );
      });

      it('writes the host files a command sees, through its HOME and its own temporary folder', async () => {
        await using root = await temporaryFiles.directory('host-env-');
        const environment = environmentIn(root.path);
        await using sandbox = await environment.open(chat('c'));

        const { stdout, exitCode } = await sandbox.run({
          command:
            'echo "$HOME"; f=$(mktemp) && echo temp > "$f" && cat "$f" && rm "$f"',
        });

        assert.deepStrictEqual(
          { stdout, exitCode },
          { stdout: `${sandbox.defaultWorkingDirectory}\ntemp\n`, exitCode: 0 },
        );
        await writeFile(`${sandbox.defaultWorkingDirectory}/host.txt`, 'host');
        assert.equal(await sandbox.readTextFile({ path: 'host.txt' }), 'host');
      });
    },
  ),
);
