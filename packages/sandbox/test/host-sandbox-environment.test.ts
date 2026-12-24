import { TemporaryFiles } from '@zukhruf/fs';
import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { relative } from 'node:path';
import type { TestContext } from 'node:test';

import { type SandboxContext, SandboxNotFoundError } from '@deepagents/sandbox';
import {
  HostSandboxEnvironment,
  HostSandboxError,
  type HostSandboxer,
} from '@deepagents/sandbox/host';
import { mxc } from '@deepagents/sandbox/mxc';
import { srt } from '@deepagents/sandbox/srt';

import {
  every,
  outcomes,
} from '../src/testing/chat-sandbox-outcomes.fixture.ts';
import { hostSandboxUnavailable } from '../src/testing/host-sandbox.fixture.ts';

const temporaryFiles = new TemporaryFiles();

function chat(chatId: string): SandboxContext {
  return { chatId, userId: 'user-1' };
}

/**
 * Runs `script`, an ES module, in a new Node process and gives its exit code
 * and stderr. SRT holds one runtime per process, which the tests of this file
 * share as they run at the same time (ADR 0026 of @zukhruf/nx), so a test that
 * reads or changes that runtime runs its steps in a process of its own (#6864).
 */
async function runInOwnProcess(t: TestContext, script: string[]) {
  const child = spawn(
    process.execPath,
    ['--input-type=module', '--eval', script.join('\n')],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const stderr: string[] = [];
  child.stderr.on(
    'data',
    (chunk: Buffer) => void stderr.push(chunk.toString()),
  );
  try {
    const code = await once(child, 'exit', { signal: t.signal }).then(
      ([exitCode]: Array<number | null>) => exitCode,
    );
    return { code, stderr: stderr.join('') };
  } finally {
    child.kill('SIGKILL');
  }
}

interface Sandboxer {
  name: string;
  /** The sandboxer with no policy of its own. */
  plain: () => HostSandboxer;
  /** The sandboxer whose commands never reach `path`. */
  denying: (path: string) => HostSandboxer;
  /** The sandboxer whose commands may also read, never write, `path`. */
  readOnly: (path: string) => HostSandboxer;
  /**
   * Whether `mktemp` without a template lands in the sandbox's TMPDIR. macOS's
   * /usr/bin/mktemp prefers the user's temporary folder (/var/folders/…/T)
   * over TMPDIR where it can find it: under SRT it can, and SRT refuses the
   * write there; under MXC it uses TMPDIR.
   */
  bareMktemp: boolean;
}

const sandboxers: Sandboxer[] = [
  {
    name: 'mxc',
    plain: () => mxc(),
    // MXC's commands reach only the paths a policy gives them.
    denying: () => mxc(),
    readOnly: (path) => mxc(() => ({ filesystem: { readonlyPaths: [path] } })),
    bareMktemp: true,
  },
  {
    name: 'srt',
    plain: () => srt(),
    // SRT's commands read the host except the user's home, so a path outside it is denied only by a policy.
    denying: (path) =>
      srt(() => ({ filesystem: { denyRead: [homedir(), path] } })),
    readOnly: (path) => srt(() => ({ filesystem: { allowRead: [path] } })),
    bareMktemp: process.platform !== 'darwin',
  },
];

/** Variables a shell or the sandboxer sets itself, whatever the host process holds. */
const SHELL_VARIABLES = new Set(['PATH', 'TERM', 'SHLVL', '_']);

void describe.each(
  sandboxers,
  async ({ name, plain, denying, readOnly, bareMktemp }) =>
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

          assert.strictEqual(
            await alsoHeld.readTextFile({ path: 'shared.txt' }),
            'one',
          );
          assert.strictEqual(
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

          assert.strictEqual(
            existsSync(sandbox.defaultWorkingDirectory),
            false,
          );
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
          assert.strictEqual(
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
              at: (outside: string, folder: string) =>
                relative(folder, `${outside}/secret.txt`),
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
              await using sandbox = await new HostSandboxEnvironment({
                namespace: 'app',
                root: root.path,
                sandbox: denying(outside.path),
              }).open(chat('c'));
              await symlink(
                `${outside.path}/secret.txt`,
                `${sandbox.defaultWorkingDirectory}/link.txt`,
              );
              await symlink(
                outside.path,
                `${sandbox.defaultWorkingDirectory}/out`,
              );
              const target = at(outside.path, sandbox.defaultWorkingDirectory);

              await assert.rejects(
                Promise.resolve(
                  call === 'read'
                    ? sandbox.readTextFile({ path: target })
                    : sandbox.writeTextFile({
                        path: target,
                        content: 'escape',
                      }),
                ),
                HostSandboxError,
              );
              const command = await sandbox.run({
                command:
                  call === 'read' ? `cat ${target}` : `echo escape > ${target}`,
              });
              // What the command did to the host, not its exit code: SRT on Linux mounts a denied folder as an empty writable tmpfs, so a write there succeeds and reaches nothing.
              assert.deepStrictEqual(
                {
                  commandRead: command.stdout.includes('host secret'),
                  secret: await readFile(`${outside.path}/secret.txt`, 'utf8'),
                  newOutside: existsSync(`${outside.path}/new.txt`),
                },
                {
                  commandRead: false,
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
              seen.push(
                (await sandbox.run({ command: 'pwd' })).stdout.trimEnd(),
              );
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
            command: `echo "$HOME"; f=$(mktemp${bareMktemp ? '' : ' "$TMPDIR/tmp.XXXXXX"'}) && echo temp > "$f" && cat "$f" && rm "$f"`,
          });

          assert.deepStrictEqual(
            { stdout, exitCode },
            {
              stdout: `${sandbox.defaultWorkingDirectory}\ntemp\n`,
              exitCode: 0,
            },
          );
          await writeFile(
            `${sandbox.defaultWorkingDirectory}/host.txt`,
            'host',
          );
          assert.strictEqual(
            await sandbox.readTextFile({ path: 'host.txt' }),
            'host',
          );
        });

        it("gives a command none of the host process's own variables", async () => {
          await using root = await temporaryFiles.directory('host-env-');
          await using sandbox = await environmentIn(root.path).open(chat('c'));

          const { stdout } = await sandbox.run({ command: 'env' });

          const inherited = stdout.split('\n').flatMap((line) => {
            const at = line.indexOf('=');
            const name = line.slice(0, at);
            return at > 0 &&
              !SHELL_VARIABLES.has(name) &&
              process.env[name] === line.slice(at + 1)
              ? [name]
              : [];
          });
          assert.deepStrictEqual(inherited, []);
        });

        it('stops a command at commandTimeout, which then exits 124', async () => {
          await using root = await temporaryFiles.directory('host-env-');
          await using sandbox = await new HostSandboxEnvironment({
            namespace: 'app',
            root: root.path,
            sandbox: plain(),
            commandTimeout: 500,
          }).open(chat('c'));
          const started = Date.now();

          const { stdout, exitCode } = await sandbox.run({
            command: 'echo started; sleep 30',
          });

          assert.deepStrictEqual(
            { stdout, exitCode, stoppedEarly: Date.now() - started < 10_000 },
            { stdout: 'started\n', exitCode: 124, stoppedEarly: true },
          );
        });

        it('lets a process that used it exit once its last sandbox closes', async (t: TestContext) => {
          await using root = await temporaryFiles.directory('host-env-');
          const { code, stderr } = await runInOwnProcess(t, [
            `import { HostSandboxEnvironment } from '@deepagents/sandbox/host';`,
            `import { ${name} } from '@deepagents/sandbox/${name}';`,
            `const environment = new HostSandboxEnvironment({ namespace: 'app', root: ${JSON.stringify(root.path)}, sandbox: ${name}() });`,
            `await using sandbox = await environment.open({ chatId: 'c', userId: 'user-1' });`,
            `await sandbox.run({ command: 'true' });`,
          ]);
          assert.strictEqual(code, 0, stderr);
        });

        it('ends the processes a command starts when the command exits', async () => {
          await using root = await temporaryFiles.directory('host-env-');
          await using sandbox = await environmentIn(root.path).open(chat('c'));

          const result = await sandbox.run({
            command: '(sleep 1; echo late > late.txt) & echo started',
          });
          // It starts after the first command's sleep and lasts longer, so a
          // surviving process has written its file once it ends.
          assert.strictEqual(
            (await sandbox.run({ command: 'sleep 2' })).exitCode,
            0,
          );

          assert.deepStrictEqual(
            { result, late: await sandbox.readTextFile({ path: 'late.txt' }) },
            {
              result: { stdout: 'started\n', stderr: '', exitCode: 0 },
              late: null,
            },
          );
        });

        it('rejects resume with SandboxNotFoundError and makes no folder, for a missing root, a chat never opened and a deleted one', async () => {
          await using root = await temporaryFiles.directory('host-env-');
          const missingRoot = `${root.path}/missing`;
          await assert.rejects(
            environmentIn(missingRoot).resume(chat('c')),
            SandboxNotFoundError,
          );
          assert.strictEqual(existsSync(missingRoot), false);

          const environment = environmentIn(root.path);
          await assert.rejects(
            environment.resume(chat('never')),
            SandboxNotFoundError,
          );
          assert.deepStrictEqual(await readdir(root.path), []);

          const opened = await environment.open(chat('deleted'));
          await opened.close();
          await environment.delete(chat('deleted'));
          await assert.rejects(
            environment.resume(chat('deleted')),
            SandboxNotFoundError,
          );
          assert.deepStrictEqual(await readdir(root.path), []);
        });

        it("resumes from another environment the chat's folder, whose handle rejects with SandboxNotFoundError once the chat is deleted", async () => {
          await using root = await temporaryFiles.directory('host-env-');
          const opened = await environmentIn(root.path).open(chat('c'));
          await opened.writeTextFile({ path: 'note.txt', content: 'kept' });
          await opened.close();

          const otherWorker = environmentIn(root.path);
          await using resumed = await otherWorker.resume(chat('c'));
          const before = {
            note: await resumed.readTextFile({ path: 'note.txt' }),
            folder: resumed.defaultWorkingDirectory,
          };
          await otherWorker.delete(chat('c'));
          await using reopened = await otherWorker.open(chat('c'));

          assert.deepStrictEqual(
            { before, afterDelete: await outcomes(resumed) },
            {
              before: { note: 'kept', folder: opened.defaultWorkingDirectory },
              afterDelete: every('SandboxNotFoundError'),
            },
          );
          assert.strictEqual(
            await reopened.readTextFile({ path: 'note.txt' }),
            null,
          );
        });

        it("runs readiness on resume, and a failed readiness rejects the resume and keeps the chat's folder", async () => {
          await using root = await temporaryFiles.directory('host-env-');
          const ready: string[] = [];
          let fail = false;
          const environment = new HostSandboxEnvironment({
            namespace: 'app',
            root: root.path,
            sandbox: plain(),
            readiness: async (sandbox) => {
              ready.push((await sandbox.run({ command: 'echo ready' })).stdout);
              if (fail) throw new Error('not ready');
            },
          });
          const opened = await environment.open(chat('c'));
          await opened.writeTextFile({ path: 'note.txt', content: 'kept' });
          await opened.close();

          await using resumed = await environment.resume(chat('c'));
          fail = true;
          await assert.rejects(environment.resume(chat('c')), /not ready/);

          assert.deepStrictEqual(
            {
              ready,
              note: await resumed.readTextFile({ path: 'note.txt' }),
            },
            { ready: ['ready\n', 'ready\n', 'ready\n'], note: 'kept' },
          );
        });
      },
    ),
);

void describe(
  'HostSandboxEnvironment: srt only',
  { skip: await hostSandboxUnavailable(srt()) },
  () => {
    const open = async (rootPath: string, sandbox = srt()) =>
      new HostSandboxEnvironment({
        namespace: 'app',
        root: rootPath,
        sandbox,
      }).open(chat('c'));

    it("reads the host outside the user's home, and no file in the home", async () => {
      await using root = await temporaryFiles.directory('host-env-');
      await using home = await temporaryFiles.directory('srt-home-', {
        parent: homedir(),
        files: { 'secret.txt': 'home secret' },
      });
      await using host = await temporaryFiles.directory('srt-host-', {
        files: { 'notes.txt': 'host notes' },
      });
      await using sandbox = await open(root.path);

      const hostCommand = await sandbox.run({
        command: `cat ${host.path}/notes.txt`,
      });
      const homeCommand = await sandbox.run({
        command: `cat ${home.path}/secret.txt`,
      });

      assert.deepStrictEqual(
        {
          hostCommand: hostCommand.stdout,
          hostFileCall: await sandbox.readTextFile({
            path: `${host.path}/notes.txt`,
          }),
          homeCommandReached: homeCommand.exitCode === 0,
        },
        {
          hostCommand: 'host notes',
          hostFileCall: 'host notes',
          homeCommandReached: false,
        },
      );
      await assert.rejects(
        Promise.resolve(
          sandbox.readTextFile({ path: `${home.path}/secret.txt` }),
        ),
        HostSandboxError,
      );
    });

    it('reaches only the domains its policy allows', async () => {
      await using root = await temporaryFiles.directory('host-env-');
      await using closed = await open(root.path);
      await using allowing = await open(
        root.path,
        srt(() => ({ allowedDomains: ['example.com'] })),
      );
      const status = async (
        sandbox: typeof closed,
        url: string,
      ): Promise<string> =>
        (
          await sandbox.run({
            command: `curl -s -o /dev/null -w '%{http_code}' ${url}`,
          })
        ).stdout;

      assert.deepStrictEqual(
        {
          allowed: await status(allowing, 'https://example.com'),
          otherDomain: await status(allowing, 'https://example.org'),
          noPolicy: await status(closed, 'https://example.com'),
        },
        { allowed: '200', otherDomain: '000', noPolicy: '000' },
      );
    });

    void it.each(['.bashrc', '.git/hooks/pre-commit'], (path) =>
      // SRT refuses these to commands only beneath the host process's own working directory (macOS), or where its scan finds them (Linux), so a file call refuses them in every writable folder.
      it(`refuses a file call that writes ${path}, one of SRT's protected files`, async () => {
        await using root = await temporaryFiles.directory('host-env-');
        await using sandbox = await open(root.path);
        await mkdir(`${sandbox.defaultWorkingDirectory}/.git/hooks`, {
          recursive: true,
        });

        await assert.rejects(
          Promise.resolve(sandbox.writeTextFile({ path, content: 'x' })),
          HostSandboxError,
        );
        assert.strictEqual(
          existsSync(`${sandbox.defaultWorkingDirectory}/${path}`),
          false,
        );
      }),
    );

    // A reset stops SRT's proxy and bridges and keeps its configuration, so its proxy port tells whether they run. The other tests' sandboxes would keep the proxy running, so the steps run in a process of their own.
    it("stops SRT's proxy once its last sandbox closes, and starts it again for the next", async (t) => {
      await using root = await temporaryFiles.directory('host-env-');
      const { code, stderr } = await runInOwnProcess(t, [
        `import { SandboxManager } from '@anthropic-ai/sandbox-runtime';`,
        `import { HostSandboxEnvironment } from '@deepagents/sandbox/host';
import { srt } from '@deepagents/sandbox/srt';`,
        `import assert from 'node:assert';`,
        `const open = () => new HostSandboxEnvironment({ namespace: 'app', root: ${JSON.stringify(root.path)}, sandbox: srt() }).open({ chatId: 'c', userId: 'user-1' });`,
        `const first = await open();`,
        `const whileOpen = SandboxManager.getProxyPort();`,
        `await first.close();`,
        `const afterLastClose = SandboxManager.getProxyPort();`,
        `await using second = await open();`,
        `assert.deepStrictEqual(`,
        `  { whileOpen: typeof whileOpen, afterLastClose, exitCode: (await second.run({ command: 'true' })).exitCode, nextProxy: typeof SandboxManager.getProxyPort() },`,
        `  { whileOpen: 'number', afterLastClose: undefined, exitCode: 0, nextProxy: 'number' },`,
        `);`,
      ]);
      assert.strictEqual(code, 0, stderr);
    });

    // SRT's configuration belongs to the whole process, so the change would refuse the commands of the other tests: the steps run in a process of their own.
    it('refuses to run a command once another part of the process configures SRT differently', async (t) => {
      await using root = await temporaryFiles.directory('host-env-');
      const { code, stderr } = await runInOwnProcess(t, [
        `import { SandboxManager } from '@anthropic-ai/sandbox-runtime';`,
        `import { HostSandboxEnvironment, HostSandboxError } from '@deepagents/sandbox/host';
import { srt } from '@deepagents/sandbox/srt';`,
        `import assert from 'node:assert';`,
        `await using sandbox = await new HostSandboxEnvironment({ namespace: 'app', root: ${JSON.stringify(root.path)}, sandbox: srt() }).open({ chatId: 'c', userId: 'user-1' });`,
        `const own = structuredClone(SandboxManager.getConfig());`,
        `assert.ok(own, 'the srt sandbox initialized SRT');`,
        `SandboxManager.updateConfig({ ...own, network: { ...own.network, allowedDomains: ['example.com'] } });`,
        `try {`,
        `  await assert.rejects(Promise.resolve(sandbox.run({ command: 'true' })), HostSandboxError);`,
        `} finally {`,
        `  SandboxManager.updateConfig(own);`,
        `}`,
        `assert.equal((await sandbox.run({ command: 'true' })).exitCode, 0);`,
      ]);
      assert.strictEqual(code, 0, stderr);
    });
  },
);

void describe('HostSandboxEnvironment files', () => {
  it("reaches the chat's folder in this process, without preparing the sandboxer or running a command, and keeps to the folder", async () => {
    await using root = await temporaryFiles.directory('host-env-');
    const prepared: string[] = [];
    const sandboxer = mxc();
    const environment = new HostSandboxEnvironment({
      namespace: 'app',
      root: root.path,
      sandbox: {
        ...sandboxer,
        prepare: (chat) => {
          prepared.push(chat.folder);
          return sandboxer.prepare(chat);
        },
      },
    });

    await environment.create(chat('c'));
    const files = await environment.files(chat('c'));
    await files.writeBinaryFile({
      path: 'uploads/pixel.bin',
      content: new Uint8Array([1, 2, 3]),
    });
    const read = await files.readBinaryFile({ path: 'uploads/pixel.bin' });
    const stats = await Promise.all(
      ['uploads/pixel.bin', 'uploads', 'missing'].map((path) =>
        files.stat({ path }),
      ),
    );
    const outside = await Promise.allSettled([
      files.readBinaryFile({ path: '../outside.txt' }),
      files.writeBinaryFile({
        path: `${root.path}/outside.txt`,
        content: new Uint8Array([1]),
      }),
    ]);
    const folders = (await readdir(root.path)).filter(
      (entry) => !entry.endsWith('.tmp') && !entry.endsWith('.id'),
    );
    const [folder] = folders;
    assert.ok(folder);
    const onHost = await readFile(`${root.path}/${folder}/uploads/pixel.bin`);
    await files[Symbol.asyncDispose]();

    assert.deepStrictEqual(
      {
        read: read && [...read],
        kinds: stats.map((stat) => stat?.type ?? null),
        outside: outside.map((outcome) =>
          outcome.status === 'rejected' &&
          outcome.reason instanceof HostSandboxError
            ? 'HostSandboxError'
            : outcome.status,
        ),
        folders: folders.length,
        onHost: [...onHost],
        prepared,
      },
      {
        read: [1, 2, 3],
        kinds: ['file', 'directory', null],
        outside: ['HostSandboxError', 'HostSandboxError'],
        folders: 1,
        onHost: [1, 2, 3],
        prepared: [],
      },
    );
    await assert.rejects(
      Promise.resolve(files.stat({ path: 'uploads' })),
      /is closed/,
    );
  });

  it('rejects files of a chat with no folder with SandboxNotFoundError and makes no folder or id', async () => {
    await using root = await temporaryFiles.directory('host-env-');
    const environment = new HostSandboxEnvironment({
      namespace: 'app',
      root: root.path,
      sandbox: mxc(),
    });

    await assert.rejects(environment.files(chat('c')), SandboxNotFoundError);

    assert.deepStrictEqual(await readdir(root.path), []);
  });

  it('rejects every files call with SandboxNotFoundError once its chat is deleted, also after the chat is made again', async () => {
    await using root = await temporaryFiles.directory('host-env-');
    const environment = new HostSandboxEnvironment({
      namespace: 'app',
      root: root.path,
      sandbox: mxc(),
    });
    await environment.create(chat('c'));
    await using stale = await environment.files(chat('c'));

    await environment.delete(chat('c'));
    const afterDelete = await Promise.allSettled([
      stale.readBinaryFile({ path: 'a' }),
      stale.writeBinaryFile({ path: 'a', content: new Uint8Array([1]) }),
      stale.stat({ path: 'a' }),
    ]);
    await environment.create(chat('c'));
    await using fresh = await environment.files(chat('c'));
    const afterRemake = await Promise.allSettled([stale.stat({ path: 'a' })]);
    const named = (outcomes: PromiseSettledResult<unknown>[]) =>
      outcomes.map((outcome) =>
        outcome.status === 'rejected' &&
        outcome.reason instanceof SandboxNotFoundError
          ? 'SandboxNotFoundError'
          : outcome.status,
      );

    assert.deepStrictEqual(
      {
        afterDelete: named(afterDelete),
        afterRemake: named(afterRemake),
        fresh: await fresh.stat({ path: 'a' }),
      },
      {
        afterDelete: [
          'SandboxNotFoundError',
          'SandboxNotFoundError',
          'SandboxNotFoundError',
        ],
        afterRemake: ['SandboxNotFoundError'],
        fresh: null,
      },
    );
  });
});
