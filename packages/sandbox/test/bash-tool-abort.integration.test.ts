import { InMemoryFs, defineCommand } from 'just-bash';
import assert from 'node:assert';
import { describe, it } from 'node:test';

import { createBashTool } from '@deepagents/sandbox';
import { createVirtualSandbox } from '@deepagents/sandbox/virtual';

describe('createBashTool abort handling', () => {
  it('stops at the next statement boundary after abort', async () => {
    const abortController = new AbortController();
    const abortNow = defineCommand('abort-now', async () => {
      abortController.abort(new Error('stop after this statement'));
      return { stdout: '', stderr: '', exitCode: 0 };
    });

    const { bash, sandbox } = await createBashTool({
      sandbox: await createVirtualSandbox({
        fs: new InMemoryFs(),
        cwd: '/',
        customCommands: [abortNow],
      }),
      workingDirectory: '/',
    });

    const execute = bash.execute;
    assert.ok(execute, 'bash tool execution should be available');
    type BashExecuteOptions = Parameters<typeof execute>[1];

    const execOptions: BashExecuteOptions = {
      abortSignal: abortController.signal,
      context: {},
      messages: [],
      toolCallId: 'call-1',
    };

    await execute(
      {
        command: 'abort-now; echo reached >/marker.txt',
        reasoning: 'verify abort stops at next statement boundary',
      },
      execOptions,
    );

    assert.strictEqual(
      await sandbox.readTextFile({ path: '/marker.txt' }),
      null,
    );
  });

  it('propagates a TimeoutError that its own signal did not raise', async () => {
    const failure = new DOMException('transport timeout', 'TimeoutError');
    const { bash } = await createBashTool({
      sandbox: {
        ...(await createVirtualSandbox({ fs: new InMemoryFs() })),
        run: () => Promise.reject(failure),
      },
    });
    assert.ok(bash.execute);

    await assert.rejects(
      Promise.resolve(
        bash.execute(
          { command: 'true', reasoning: 'a transport failure' },
          {
            abortSignal: new AbortController().signal,
            context: {},
            messages: [],
            toolCallId: 'call-1',
          },
        ),
      ),
      (error) => error === failure,
    );
  });
});
