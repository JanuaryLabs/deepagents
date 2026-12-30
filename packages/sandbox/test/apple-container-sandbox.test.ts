import { TemporaryFiles } from '@zukhruf/fs';
import spawn from 'nano-spawn';
import assert from 'node:assert';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { type DisposableSandbox, pkg } from '@deepagents/sandbox';
import {
  AppleContainerImageBuildError,
  AppleContainerSandboxError,
  AppleContainerVolumePathError,
  appleEngine,
  createAppleContainerSandbox,
  useAppleContainerSandbox,
} from '@deepagents/sandbox/apple-container';

import { appleContainerUnavailable } from '../src/testing/apple-container.fixture.ts';
import {
  everySessionOperation,
  sessionOutcomes,
} from '../src/testing/chat-sandbox-outcomes.fixture.ts';

const temporaryFiles = new TemporaryFiles();

const ALPINE = 'docker.io/library/bash:5.3-alpine3.24';

/**
 * Pure input validation — runs everywhere (no container runtime needed) since
 * every case throws before any `container` CLI call is made.
 */
describe('createAppleContainerSandbox validation', () => {
  it('rejects an invalid env var key', async () => {
    await assert.rejects(
      createAppleContainerSandbox({ env: { 'BAD=KEY': 'v' } }),
      AppleContainerSandboxError,
    );
  });

  it('rejects a non-absolute containerPath', async () => {
    await assert.rejects(
      createAppleContainerSandbox({
        volumes: [
          { type: 'bind', hostPath: tmpdir(), containerPath: 'relative' },
        ],
      }),
      AppleContainerVolumePathError,
    );
  });

  it('rejects a bind mount whose host path does not exist', async () => {
    await assert.rejects(
      createAppleContainerSandbox({
        volumes: [
          {
            type: 'bind',
            hostPath: '/definitely/not/a/real/path/xyz',
            containerPath: '/data',
          },
        ],
      }),
      AppleContainerVolumePathError,
    );
  });

  it('rejects duplicate containerPaths', async () => {
    await assert.rejects(
      createAppleContainerSandbox({
        volumes: [
          { type: 'bind', hostPath: tmpdir(), containerPath: '/data' },
          { type: 'bind', hostPath: tmpdir(), containerPath: '/data' },
        ],
      }),
      AppleContainerVolumePathError,
    );
  });
});

describe('appleEngine.runArgs', () => {
  it('passes explicit DNS nameservers to the container runtime', () => {
    const args = appleEngine.runArgs(
      ALPINE,
      'sandbox-dns',
      { dns: ['1.1.1.1', '8.8.8.8'] },
      '/workspace',
    );

    assert.strictEqual(args.filter((arg) => arg === '--dns').length, 2);
    assert.ok(args.includes('1.1.1.1'));
    assert.ok(args.includes('8.8.8.8'));
  });

  it('sets no memory or CPU limit unless resources sets one', () => {
    const unset = appleEngine.runArgs(
      ALPINE,
      'sandbox-plain',
      {},
      '/workspace',
    );
    const set = appleEngine.runArgs(
      ALPINE,
      'sandbox-limited',
      { resources: { memory: '512M', cpus: 1 } },
      '/workspace',
    );

    assert.ok(!unset.includes('--memory'));
    assert.ok(!unset.includes('--cpus'));
    assert.deepStrictEqual(
      [set[set.indexOf('--memory') + 1], set[set.indexOf('--cpus') + 1]],
      ['512M', '1'],
    );
  });
});

const unavailable = await appleContainerUnavailable();

describe('Apple container sandbox (runtime)', { skip: unavailable }, () => {
  it('defaults to an Alpine image', async () => {
    await using sandbox = await createAppleContainerSandbox();
    const result = await sandbox.run({ command: 'cat /etc/os-release' });
    assert.strictEqual(result.exitCode, 0);
    assert.match(result.stdout, /alpine/i);
  });

  it('passes environment variables', async () => {
    await using sandbox = await createAppleContainerSandbox({
      env: { GREETING: 'hi-there' },
    });
    const result = await sandbox.run({ command: 'echo "$GREETING"' });
    assert.strictEqual(result.stdout, 'hi-there\n');
  });

  it('round-trips a large file across multiple write chunks', async () => {
    await using sandbox = await createAppleContainerSandbox();
    const big = `${'x'.repeat(50_000)}\n${'y'.repeat(50_000)}`;
    await sandbox.writeTextFile({ path: '/workspace/big.txt', content: big });
    const read = await sandbox.readTextFile({ path: '/workspace/big.txt' });
    assert.strictEqual(read, big);
  });

  it('creates and removes a managed named volume', async () => {
    const volName = `mvol-${process.pid}`;
    await useAppleContainerSandbox(
      {
        volumes: [
          {
            type: 'volume',
            name: volName,
            containerPath: '/data',
            lifecycle: 'managed',
            readOnly: false,
          },
        ],
      },
      async (sandbox) => {
        const write = await sandbox.run({
          command: 'echo persisted > /data/m',
        });
        assert.strictEqual(write.exitCode, 0);
        const read = await sandbox.run({ command: 'cat /data/m' });
        assert.strictEqual(read.stdout, 'persisted\n');
      },
    );
    const ls = await spawn('container', ['volume', 'ls', '--format', 'json']);
    assert.ok(
      !ls.stdout.includes(volName),
      'managed volume should be removed on dispose',
    );
  });

  it('runs installers (pkg) against the real package manager', async () => {
    await useAppleContainerSandbox(
      { image: ALPINE, dns: ['1.1.1.1'], installers: [pkg(['jq'])] },
      async (sandbox) => {
        const result = await sandbox.run({
          command: 'echo \'{"a":1}\' | jq .a',
        });
        assert.strictEqual(result.exitCode, 0);
        assert.strictEqual(result.stdout, '1\n');
      },
    );
  });

  it('rejects a failing Dockerfile build with AppleContainerImageBuildError under showBuildLogs', async () => {
    await assert.rejects(
      createAppleContainerSandbox({
        dockerfile: `FROM ${ALPINE}\nRUN echo ${crypto.randomUUID()} && exit 3\n`,
        showBuildLogs: true,
      }),
      AppleContainerImageBuildError,
    );
  });

  it('creates the workdir when Bash exists without sh', async () => {
    await useAppleContainerSandbox(
      {
        dockerfile: `FROM ${ALPINE}\nRUN rm /bin/sh\n`,
      },
      async (sandbox) => {
        const result = await sandbox.run({ command: 'pwd' });
        assert.strictEqual(result.exitCode, 0, result.stderr);
        assert.strictEqual(result.stdout, '/workspace\n');
      },
    );
  });

  it('mounts a read-only host bind volume', async () => {
    await using dir = await temporaryFiles.directory('apple-sbx-bind-');
    await writeFile(join(dir.path, 'note.txt'), 'from-host');
    await useAppleContainerSandbox(
      {
        volumes: [
          { type: 'bind', hostPath: dir.path, containerPath: '/mnt/data' },
        ],
      },
      async (sandbox) => {
        const read = await sandbox.run({ command: 'cat /mnt/data/note.txt' });
        assert.strictEqual(read.stdout, 'from-host');
        const write = await sandbox.run({
          command: 'echo x > /mnt/data/should-fail 2>&1',
        });
        assert.notStrictEqual(write.exitCode, 0);
      },
    );
  });

  it('rejects every operation with SandboxNotFoundError once its container is removed outside the sandbox', async () => {
    await using sandbox = await createAppleContainerSandbox();
    await spawn('container', [
      'delete',
      '--force',
      await containerName(sandbox),
    ]);

    assert.deepStrictEqual(
      await sessionOutcomes(sandbox),
      everySessionOperation('SandboxNotFoundError'),
    );
  });
});

/** The CLI makes a container's hostname its name. */
async function containerName(sandbox: DisposableSandbox): Promise<string> {
  const name =
    (await sandbox.readTextFile({ path: '/etc/hostname' }))?.trim() ?? '';
  assert.notStrictEqual(name, '', 'the sandbox has a hostname');
  return name;
}
