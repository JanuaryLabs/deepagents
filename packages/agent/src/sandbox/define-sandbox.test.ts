import { test } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';

import { defineSandbox } from '@deepagents/agent';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';
import { VirtualSandboxEnvironment } from '@deepagents/sandbox/virtual';

void test.each([-1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1], (idleTimeoutMs) =>
  test(`defineSandbox rejects the idle time ${idleTimeoutMs}, which is not a non-negative safe integer or false`, () => {
    const environment = new DockerSandboxEnvironment({ namespace: 'app' });

    assert.throws(
      () => defineSandbox(environment, { idleTimeoutMs }),
      {
        name: 'RangeError',
        message: 'idleTimeoutMs must be a non-negative safe integer or false.',
      },
      `idleTimeoutMs ${idleTimeoutMs}`,
    );
  }),
);

test('defineSandbox declares the idle time of a stoppable environment', () => {
  const environment = new DockerSandboxEnvironment({ namespace: 'app' });
  const idleTimes: Array<number | false> = [0, 1000, false];

  assert.deepStrictEqual(
    idleTimes.map((idleTimeoutMs) => {
      const declaration = defineSandbox(environment, { idleTimeoutMs });
      return {
        environment: declaration.environment,
        idleTimeoutMs: declaration.idleTimeoutMs,
        open: typeof declaration.open,
      };
    }),
    idleTimes.map((idleTimeoutMs) => ({
      environment,
      idleTimeoutMs,
      open: 'function',
    })),
  );
});

test('defineSandbox declares no idle time for an environment that cannot stop its sandboxes', () => {
  const environment = new VirtualSandboxEnvironment();
  const declaration = defineSandbox(environment);

  assert.deepStrictEqual(
    { keys: Object.keys(declaration), environment: declaration.environment },
    { keys: ['environment', 'open'], environment },
  );
});

test("defineSandbox works in the chat sandbox's own directory, unless workingDirectory overrides it", async () => {
  const environment = new VirtualSandboxEnvironment({ cwd: '/home/agent' });
  const chat = { chatId: 'chat-1', userId: 'user-1' };
  const reported = await defineSandbox(environment).open(chat);
  await using reportedSandbox = reported.sandbox;
  const overridden = await defineSandbox(environment, {
    workingDirectory: '/srv/app',
  }).open(chat);
  await using overriddenSandbox = overridden.sandbox;

  assert.deepStrictEqual(
    {
      reported: reported.workingDirectory,
      startsIn: (await reportedSandbox.run({ command: 'pwd' })).stdout,
      overridden: overridden.workingDirectory,
    },
    {
      reported: '/home/agent',
      startsIn: '/home/agent\n',
      overridden: '/srv/app',
    },
  );
  assert.equal(overriddenSandbox.defaultWorkingDirectory, '/home/agent');
});
