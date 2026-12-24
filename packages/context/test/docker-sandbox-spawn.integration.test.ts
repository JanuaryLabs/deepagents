import { waitFor } from '@zukhruf/testing/async';
import { DockerTestbed } from '@zukhruf/testing/docker';
import { type UIMessage, generateId, isToolUIPart } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert';
import { text as streamText } from 'node:stream/consumers';
import { describe, it } from 'node:test';
import { z } from 'zod';

import {
  ContextEngine,
  InMemoryContextStore,
  agent,
  chat,
} from '@deepagents/context';
import { createBashTool } from '@deepagents/sandbox';
import { createDockerSandbox } from '@deepagents/sandbox/docker';

import { execEvents, execsOf } from '../src/testing/exec-events.fixture.ts';
import { readFirstChunk } from '../src/testing/read-first-chunk.fixture.ts';
import {
  textResult,
  toolCallResult,
} from '../src/testing/stream-results.fixture.ts';

const testbed = new DockerTestbed({ environment: process.env });
const defaults = { container: await testbed.defaults() };

function userMessage(text: string): UIMessage {
  return { id: generateId(), role: 'user', parts: [{ type: 'text', text }] };
}

/** Calls `bash` with `command` first, and answers in text from then on. */
function bashThenText(command: string) {
  const model: MockLanguageModelV4 = new MockLanguageModelV4({
    doStream: async () =>
      model.doStreamCalls.length === 1
        ? toolCallResult({
            toolCallId: 'call-1',
            toolName: 'bash',
            input: JSON.stringify({ command, reasoning: 'run it' }),
          })
        : textResult('done'),
  });
  return model;
}

async function storedBashPart(store: InMemoryContextStore, chatId: string) {
  const stored = new ContextEngine({ store, chatId, userId: 'user' });
  const part = (await stored.getMessages())
    .flatMap((message) => message.parts)
    .find(isToolUIPart);
  assert.ok(part);
  return part;
}

describe('Docker Sandbox — spawn', () => {
  describe('failure modes', () => {
    it('wait rejects with the abort reason when aborted mid-stream', async () => {
      await using sandbox = await createDockerSandbox(defaults);
      assert.strictEqual(
        typeof sandbox.spawn,
        'function',
        'docker sandbox must expose spawn',
      );
      const controller = new AbortController();
      const reason = new Error('stop');
      const child = await sandbox.spawn({
        command: 'printf hi; while :; do sleep 1; done',
        abortSignal: controller.signal,
      });

      assert.strictEqual(await readFirstChunk(child.stdout), 'hi');

      const drained = streamText(child.stdout);
      controller.abort(reason);

      await assert.rejects(
        Promise.resolve(child.wait()),
        (error) => error === reason,
      );
      await drained;
    });

    it('exit resolves with non-zero code on command failure', async () => {
      await using sandbox = await createDockerSandbox(defaults);
      assert.strictEqual(
        typeof sandbox.spawn,
        'function',
        'docker sandbox must expose spawn',
      );
      const child = await sandbox.spawn({ command: 'exit 42' });
      await streamText(child.stdout);
      await streamText(child.stderr);
      assert.deepStrictEqual(await child.wait(), { exitCode: 42 });
    });

    it('stdout and stderr both close after the child exits', async () => {
      await using sandbox = await createDockerSandbox(defaults);
      assert.strictEqual(
        typeof sandbox.spawn,
        'function',
        'docker sandbox must expose spawn',
      );
      const child = await sandbox.spawn({ command: 'echo hi; echo err >&2' });
      const [out, err, info] = await Promise.all([
        streamText(child.stdout),
        streamText(child.stderr),
        child.wait(),
      ]);
      assert.strictEqual(out.trim(), 'hi');
      assert.strictEqual(err.trim(), 'err');
      assert.deepStrictEqual(info, { exitCode: 0 });
    });
  });

  describe('live streaming', () => {
    it('delivers stdout bytes before the child exits', async () => {
      await using sandbox = await createDockerSandbox(defaults);
      assert.strictEqual(
        typeof sandbox.spawn,
        'function',
        'docker sandbox must expose spawn',
      );
      const child = await sandbox.spawn({
        command: 'printf hi; sleep 1; printf bye',
      });

      const winner = await Promise.race([
        readFirstChunk(child.stdout).then(() => 'chunk' as const),
        Promise.resolve(child.wait()).then(() => 'exit' as const),
      ]);
      assert.strictEqual(
        winner,
        'chunk',
        'first stdout chunk must arrive before the child exits (proves live streaming)',
      );

      const rest = await streamText(child.stdout);
      const info = await child.wait();
      assert.strictEqual(rest, 'bye');
      assert.strictEqual(info.exitCode, 0);
    });

    it('streams stderr independently of stdout', async () => {
      await using sandbox = await createDockerSandbox(defaults);
      assert.strictEqual(
        typeof sandbox.spawn,
        'function',
        'docker sandbox must expose spawn',
      );
      const child = await sandbox.spawn({
        command: 'echo "to stdout"; echo "to stderr" >&2; echo "also stdout"',
      });
      const [out, err] = await Promise.all([
        streamText(child.stdout),
        streamText(child.stderr),
        child.wait(),
      ]);
      assert.deepStrictEqual(out.trim().split('\n'), [
        'to stdout',
        'also stdout',
      ]);
      assert.strictEqual(err.trim(), 'to stderr');
    });
  });

  describe('spawn options', () => {
    it('forwards env into the child', async () => {
      await using sandbox = await createDockerSandbox(defaults);
      assert.strictEqual(
        typeof sandbox.spawn,
        'function',
        'docker sandbox must expose spawn',
      );
      const child = await sandbox.spawn({
        command: 'printf "%s" "$MY_VAR"',
        env: { MY_VAR: 'hello-from-host' },
      });
      const text = await streamText(child.stdout);
      const info = await child.wait();
      assert.strictEqual(text, 'hello-from-host');
      assert.strictEqual(info.exitCode, 0);
    });

    it('forwards the working directory into the child', async () => {
      await using sandbox = await createDockerSandbox(defaults);
      assert.strictEqual(
        typeof sandbox.spawn,
        'function',
        'docker sandbox must expose spawn',
      );
      const child = await sandbox.spawn({
        command: 'pwd',
        workingDirectory: '/tmp',
      });
      const text = await streamText(child.stdout);
      const info = await child.wait();
      assert.strictEqual(text.trim(), '/tmp');
      assert.strictEqual(info.exitCode, 0);
    });
  });

  describe('run signal retrofit', () => {
    it('honors abortSignal (no longer silently dropped)', async (t) => {
      await using sandbox = await createDockerSandbox(defaults);
      const events = await execEvents(testbed, sandbox, t.signal);
      try {
        const [command] = execsOf(events, 'touch /workspace/after-abort');
        const controller = new AbortController();
        const exec = sandbox.run({
          command: 'sleep 10; touch /workspace/after-abort',
          abortSignal: controller.signal,
        });
        await command.started;
        controller.abort();
        await assert.rejects(
          Promise.resolve(exec),
          (error) => error === controller.signal.reason,
        );
        assert.strictEqual(await command.ended, '137');
        assert.strictEqual(
          await sandbox.stat({ path: '/workspace/after-abort' }),
          null,
        );
      } finally {
        events.destroy();
      }
    });
  });

  describe('guest process termination', () => {
    it('enforces commandTimeout for run and spawn without delayed writes', async (t) => {
      await using timedSandbox = await createDockerSandbox({
        ...defaults,
        commandTimeout: 100,
      });
      const events = await execEvents(testbed, timedSandbox, t.signal);
      try {
        const [execute, spawned] = execsOf(
          events,
          'printf leaked > /workspace/execute-timeout-leaked',
          'printf leaked > /workspace/spawn-timeout-leaked',
        );

        const executeResult = await timedSandbox.run({
          command:
            'sleep 0.5; printf leaked > /workspace/execute-timeout-leaked',
        });
        assert.strictEqual(executeResult.exitCode, 124);

        assert.strictEqual(typeof timedSandbox.spawn, 'function');
        const child = await timedSandbox.spawn({
          command:
            'printf "%s:%s" "$MANAGED" "$PWD"; printf managed-err >&2; sleep 0.5; printf leaked > /workspace/spawn-timeout-leaked',
          workingDirectory: '/tmp',
          env: { MANAGED: 'yes' },
        });
        const [stdout, stderr, exit] = await Promise.all([
          streamText(child.stdout),
          streamText(child.stderr),
          child.wait(),
        ]);
        assert.strictEqual(stdout, 'yes:/tmp');
        assert.match(stderr, /managed-err/);
        assert.deepStrictEqual(exit, { exitCode: 124 });

        await Promise.all([execute.ended, spawned.ended]);
        const sentinel = await timedSandbox.run({
          command:
            'test ! -e /workspace/execute-timeout-leaked && test ! -e /workspace/spawn-timeout-leaked',
        });
        assert.strictEqual(sentinel.exitCode, 0);
      } finally {
        events.destroy();
      }
    });

    it('keeps caller abort distinct from the configured deadline', async (t) => {
      await using abortableSandbox = await createDockerSandbox({
        ...defaults,
        commandTimeout: 60_000,
      });
      const events = await execEvents(testbed, abortableSandbox, t.signal);
      try {
        const [loop] = execsOf(
          events,
          'printf leaked > /workspace/abort-leaked',
        );
        assert.strictEqual(typeof abortableSandbox.spawn, 'function');
        const controller = new AbortController();
        const reason = new Error('stop');
        const child = await abortableSandbox.spawn({
          command:
            'printf ready; while [ ! -e /workspace/release-aborted-command ]; do sleep 0.05; done; printf leaked > /workspace/abort-leaked',
          abortSignal: controller.signal,
        });

        assert.strictEqual(await readFirstChunk(child.stdout), 'ready');
        controller.abort(reason);
        await assert.rejects(
          Promise.resolve(child.wait()),
          (error) => error === reason,
        );

        // A loop that survived the abort writes once released, then exits.
        await abortableSandbox.run({
          command: 'touch /workspace/release-aborted-command',
        });
        await loop.ended;
        const sentinel = await abortableSandbox.run({
          command: 'test ! -e /workspace/abort-leaked',
        });
        assert.strictEqual(sentinel.exitCode, 0);
      } finally {
        events.destroy();
      }
    });
  });

  describe('through createBashTool', () => {
    it('records a cancelled bash call when the turn aborts, ends the turn, and lets the next turn replay it', async (t) => {
      await using backend = await createDockerSandbox(defaults);
      const store = new InMemoryContextStore();
      const context = new ContextEngine({
        store,
        chatId: 'aborted-turn',
        userId: 'user',
      });
      const model = bashThenText('touch started; sleep 10; touch late');
      const chatAgent = agent({
        sandbox: await createBashTool({
          sandbox: backend,
          workingDirectory: '/workspace',
        }),
        name: 'aborted-turn',
        context,
        model,
      });
      await context.continue(userMessage('go'));
      const controller = new AbortController();
      const reason = new Error('stop');

      const events = await execEvents(testbed, backend, t.signal);
      try {
        const [command] = execsOf(
          events,
          'touch started; sleep 10; touch late',
        );
        const stream = await chat(chatAgent, {
          abortSignal: controller.signal,
        });
        const consumed = Array.fromAsync(stream);
        await command.started;
        controller.abort(reason);
        await assert.rejects(consumed, (error) => error === reason);

        await waitFor(
          async () =>
            assert.deepStrictEqual(
              await storedBashPart(store, 'aborted-turn').then(
                ({ state, errorText }) => ({ state, errorText }),
              ),
              { state: 'output-error', errorText: 'aborted' },
            ),
          { signal: t.signal },
        );
        assert.strictEqual(model.doStreamCalls.length, 1);

        await context.continue(userMessage('again'));
        await Array.fromAsync(await chat(chatAgent));
        await command.ended;

        assert.deepStrictEqual(
          model.doStreamCalls[1]?.prompt
            .filter((message) => message.role === 'tool')
            .flatMap((message) => message.content)
            .map((part) => part.type === 'tool-result' && part.output),
          [{ type: 'error-text', value: 'aborted' }],
        );
        assert.strictEqual(
          await backend.stat({ path: '/workspace/late' }),
          null,
        );
      } finally {
        events.destroy();
      }
    });

    it('returns a timed-out result the model reads when a bash call passes its tool timeout, and stops the command', async (t) => {
      await using backend = await createDockerSandbox(defaults);
      const store = new InMemoryContextStore();
      const context = new ContextEngine({
        store,
        chatId: 'tool-timeout',
        userId: 'user',
      });
      const model = bashThenText('echo partial; sleep 10; touch late');
      const chatAgent = agent({
        sandbox: await createBashTool({
          sandbox: backend,
          workingDirectory: '/workspace',
        }),
        name: 'tool-timeout',
        context,
        model,
        timeout: { tools: { bashMs: 1_500 } },
      });
      await context.continue(userMessage('go'));

      const events = await execEvents(testbed, backend, t.signal);
      try {
        const [command] = execsOf(events, 'echo partial; sleep 10; touch late');
        await Array.fromAsync(await chat(chatAgent));
        await command.ended;
      } finally {
        events.destroy();
      }

      const part = await storedBashPart(store, 'tool-timeout');
      assert.strictEqual(part.state, 'output-available');
      const { stdout, stderr, exitCode } = z
        .object({
          stdout: z.string(),
          stderr: z.string(),
          exitCode: z.number(),
        })
        .parse(part.output);
      assert.deepStrictEqual(
        { stdout, exitCode },
        { stdout: '', exitCode: 124 },
      );
      const [, elapsed] =
        /^Command timed out after (\d+) ms$/.exec(stderr) ?? [];
      assert.ok(Number(elapsed) >= 1_500, stderr);
      assert.deepStrictEqual(
        model.doStreamCalls[1]?.prompt
          .filter((message) => message.role === 'tool')
          .flatMap((message) => message.content)
          .map((part) => part.type === 'tool-result' && part.output.type),
        ['json'],
      );
      assert.strictEqual(await backend.stat({ path: '/workspace/late' }), null);
    });

    it('ends the turn when the total timeout fires during a bash call, and stops the command', async (t) => {
      await using backend = await createDockerSandbox(defaults);
      const store = new InMemoryContextStore();
      const context = new ContextEngine({
        store,
        chatId: 'total-timeout',
        userId: 'user',
      });
      const model = bashThenText('sleep 10; touch late');
      const chatAgent = agent({
        sandbox: await createBashTool({
          sandbox: backend,
          workingDirectory: '/workspace',
        }),
        name: 'total-timeout',
        context,
        model,
        timeout: { totalMs: 1_500 },
      });
      await context.continue(userMessage('go'));

      const events = await execEvents(testbed, backend, t.signal);
      try {
        const [command] = execsOf(events, 'sleep 10; touch late');
        await Array.fromAsync(await chat(chatAgent)).catch((error: unknown) => {
          // The total timeout ends the turn with its TimeoutError.
          if (error instanceof DOMException && error.name === 'TimeoutError') {
            return;
          }
          throw error;
        });
        await command.ended;
      } finally {
        events.destroy();
      }

      const { state, errorText } = await storedBashPart(store, 'total-timeout');
      assert.deepStrictEqual(
        { state, errorText },
        { state: 'output-error', errorText: 'aborted' },
      );
      assert.strictEqual(model.doStreamCalls.length, 1);
      assert.strictEqual(await backend.stat({ path: '/workspace/late' }), null);
    });

    it('fails an aborted bash call with the abort reason, stops the command, and skips onAfterBashCall', async (t) => {
      await using sandbox = await createDockerSandbox(defaults);
      const afterCalls: string[] = [];
      const { bash } = await createBashTool({
        sandbox,
        workingDirectory: '/workspace',
        onAfterBashCall: ({ command }) => {
          afterCalls.push(command);
        },
      });
      assert.ok(bash.execute);
      const controller = new AbortController();
      const reason = new Error('stop');

      const events = await execEvents(testbed, sandbox, t.signal);
      try {
        const [command] = execsOf(
          events,
          'touch started; sleep 10; touch late',
        );
        const call = Promise.resolve(
          bash.execute(
            {
              command: 'touch started; sleep 10; touch late',
              reasoning: 'an aborted call',
            },
            {
              abortSignal: controller.signal,
              context: {},
              messages: [],
              toolCallId: 'aborted-call',
            },
          ),
        );
        await command.started;
        controller.abort(reason);

        await assert.rejects(call, (error) => error === reason);
        await command.ended;
        assert.strictEqual(
          await sandbox.stat({ path: '/workspace/late' }),
          null,
        );
        assert.deepStrictEqual(afterCalls, []);
      } finally {
        events.destroy();
      }
    });

    it('exposes spawn on the wrapped sandbox', async () => {
      await using sandbox = await createDockerSandbox(defaults);
      const agent = await createBashTool({
        sandbox,
        workingDirectory: '/workspace',
      });
      assert.strictEqual(
        typeof agent.sandbox.spawn,
        'function',
        'createBashTool must forward spawn from the backend',
      );
    });

    it('streams live stdout through the wrapper', async () => {
      await using sandbox = await createDockerSandbox(defaults);
      const agent = await createBashTool({
        sandbox,
        workingDirectory: '/workspace',
      });
      assert.strictEqual(typeof agent.sandbox.spawn, 'function');
      const child = await agent.sandbox.spawn({
        command: 'printf hi; sleep 1; printf bye',
      });

      const winner = await Promise.race([
        readFirstChunk(child.stdout).then(() => 'chunk' as const),
        child.wait().then(() => 'exit' as const),
      ]);
      assert.strictEqual(
        winner,
        'chunk',
        'first stdout chunk must arrive before exit through createBashTool',
      );

      const rest = await streamText(child.stdout);
      const info = await child.wait();
      assert.strictEqual(rest, 'bye');
      assert.strictEqual(info.exitCode, 0);
    });

    // Spawn file-change tracking is covered by file-changes.integration.test.ts
    // (real strace image); this suite focuses on the spawn streaming contract.
  });
});
