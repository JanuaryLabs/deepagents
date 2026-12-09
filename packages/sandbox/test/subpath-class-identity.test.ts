import { DockerTestbed } from '@zukhruf/testing/docker';
import assert from 'node:assert';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';

import { SandboxNotFoundError } from '@deepagents/sandbox';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';
import { VirtualSandboxEnvironment } from '@deepagents/sandbox/virtual';

// ADR 0003: a backend subpath throws the root's own SandboxNotFoundError, so a
// host that imports the class from the root catches what every backend throws.
describe('SandboxNotFoundError across subpaths', () => {
  it('rejects a deleted virtual sandbox handle with the root SandboxNotFoundError', async () => {
    const environment = new VirtualSandboxEnvironment();
    const chat = { chatId: 'chat-1', userId: 'user-1' };
    await using held = await environment.open(chat);

    await environment.delete(chat);

    await assert.rejects(
      Promise.resolve(held.run({ command: 'true' })),
      (error) => error instanceof SandboxNotFoundError,
    );
  });

  it('rejects a deleted Docker sandbox handle with the root SandboxNotFoundError', async () => {
    const testbed = new DockerTestbed({ environment: process.env });
    const environment = new DockerSandboxEnvironment({
      namespace: `test-${randomUUID()}`,
      container: await testbed.defaults(),
    });
    const chat = { chatId: 'chat-1', userId: 'user-1' };
    try {
      await using held = await environment.open(chat);

      await environment.delete(chat);

      await assert.rejects(
        Promise.resolve(held.run({ command: 'true' })),
        (error) => error instanceof SandboxNotFoundError,
      );
    } finally {
      await environment.delete(chat);
    }
  });
});
