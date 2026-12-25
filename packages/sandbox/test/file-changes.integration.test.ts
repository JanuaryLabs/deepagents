import type { LanguageModelV4Prompt } from '@ai-sdk/provider';
import { waitFor } from '@zukhruf/testing/async';
import { DockerTestbed } from '@zukhruf/testing/docker';
import { generateText, isStepCount } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { build } from 'esbuild';
import assert from 'node:assert';
import { describe, it } from 'node:test';
import { z } from 'zod';

import {
  BashException,
  type CommandResult,
  createBashTool,
} from '@deepagents/sandbox';
import { createDockerSandbox } from '@deepagents/sandbox/docker';
import {
  type FileChange,
  withStraceFileChanges,
} from '@deepagents/sandbox/strace';

import { execEvents, execsOf } from '../src/testing/exec-events.fixture.ts';
import { readFirstChunk } from '../src/testing/read-first-chunk.fixture.ts';

const testbed = new DockerTestbed({ environment: process.env });
const defaults = { container: await testbed.defaults() };

// Native-arch image with strace + python3 baked in. ContainerfileStrategy
// content-hash-caches the build, so the apt install runs once per machine.
const STRACE_IMAGE =
  'FROM debian:stable-slim\n' +
  'RUN apt-get update && apt-get install -y --no-install-recommends strace python3 ' +
  '&& rm -rf /var/lib/apt/lists/*\n';

// `selfTestStrace` runs in-process (nano-spawn + node:fs), so the probe tests
// exercise it the way the real consumer does: a node process inside the
// container. That needs node AND the probe code in the image. `node:lts-slim` is
// debian-based, so apt adds strace; the strace-less variant reuses the same base
// minus that layer.
const NODE_BASE = 'node:lts-slim';
const NODE_STRACE_IMAGE =
  `FROM ${NODE_BASE}\n` +
  'RUN apt-get update && apt-get install -y --no-install-recommends strace ' +
  '&& rm -rf /var/lib/apt/lists/*\n';

// The probe imports a workspace package + nano-spawn, neither of which exists
// inside the container, so we esbuild it (plus a thin driver) into one
// self-contained ESM file, drop it in via `writeTextFile`, and run it with `node`.
// The driver maps the probe's outcome onto stdout: `OK` on success, or
// `REASON:<reason>` when it throws StraceUnavailableError — the same
// classification the host-side assertions used to read off the thrown error.
async function buildProbeBundle(): Promise<string> {
  const driver = [
    `import { selfTestStrace, StraceUnavailableError } from '@deepagents/sandbox/strace';`,
    'try {',
    '  await selfTestStrace();',
    `  process.stdout.write('OK');`,
    '} catch (err) {',
    '  if (err instanceof StraceUnavailableError) process.stdout.write(`REASON:${err.reason}`);',
    '  else throw err;',
    '}',
  ].join('\n');
  const result = await build({
    stdin: { contents: driver, resolveDir: import.meta.dirname, loader: 'ts' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
  });
  return result.outputFiles[0].text;
}

const probeBundle = await buildProbeBundle();

type DockerBackend = Awaited<ReturnType<typeof createDockerSandbox>>;

async function runProbe(backend: DockerBackend): Promise<CommandResult> {
  await backend.writeTextFile({ path: '/probe.mjs', content: probeBundle });
  return backend.run({ command: 'node /probe.mjs' });
}

// `withStraceFileChanges` attaches the observed changes to a command result as
// `meta.fileChanges`; `meta` is an open record, so read them back through the
// shape the producer writes.
const bashMetaSchema = z
  .object({
    fileChanges: z
      .array(
        z.object({
          op: z.enum(['write', 'delete', 'rename']),
          path: z.string(),
          from: z.string().optional(),
          timestamp: z.number(),
        }),
      )
      .default([]),
  })
  .prefault({});

const ops = (changes: FileChange[]) =>
  changes.map((c) => ({
    op: c.op,
    path: c.path,
    ...(c.from !== undefined && c.from !== '' ? { from: c.from } : {}),
  }));

const drainStream = async (
  stream: ReadableStream<Uint8Array>,
): Promise<void> => {
  const reader = stream.getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
};

const toolCall = (
  toolName: string,
  toolCallId: string,
  input: Record<string, unknown>,
) => ({
  type: 'tool-call' as const,
  toolCallId,
  toolName,
  input: JSON.stringify(input),
});

const bashToolCall = (toolCallId: string, command: string) =>
  toolCall('bash', toolCallId, { command, reasoning: 'r' });

const writeFileToolCall = (toolCallId: string, path: string, content: string) =>
  toolCall('writeFile', toolCallId, { path, content });

// One assistant turn issuing the given tool calls, wrapped in the V3 usage /
// finishReason envelope the mock model requires (an easy fixture to get wrong —
// see the agent-testing notes on V3 shapes).
const toolCallsResponse = (content: ReturnType<typeof toolCall>[]) => ({
  finishReason: { unified: 'tool-calls' as const, raw: undefined },
  usage: {
    inputTokens: {
      total: 1,
      noCache: 1,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: { total: 1, text: 1, reasoning: undefined },
  },
  content,
  warnings: [],
});

const stopResponse = {
  finishReason: { unified: 'stop' as const, raw: undefined },
  usage: toolCallsResponse([]).usage,
  content: [{ type: 'text' as const, text: 'done' }],
  warnings: [],
};

function toolResultOutputs(prompt: LanguageModelV4Prompt) {
  return prompt.flatMap((message) =>
    message.role === 'tool'
      ? message.content
          .filter((part) => part.type === 'tool-result')
          .map((part) => part.output)
      : [],
  );
}

interface Recorder {
  /** Flatten + clear changes seen via onFileChanges since the last drain. */
  drain(): FileChange[];
  /** Per-command groups (one entry per run/spawn that emitted). */
  readonly calls: FileChange[][];
}

describe('strace file-change tracking (docker backend)', () => {
  const ROOT = `/work-${process.pid}`;

  // The public surface is the onFileChanges callback (fired per command); the
  // recorder accumulates it and exposes a drain() for per-command assertions.
  async function withSandbox<T>(
    fn: (
      s: Awaited<ReturnType<typeof createBashTool>>,
      rec: Recorder,
    ) => Promise<T>,
  ): Promise<T> {
    const calls: FileChange[][] = [];
    const rec: Recorder = {
      drain() {
        const flat = calls.flat();
        calls.length = 0;
        return flat;
      },
      calls,
    };
    const backend = await createDockerSandbox({
      ...defaults,
      dockerfile: STRACE_IMAGE,
    });
    const tracked = await withStraceFileChanges(backend, {
      include: [ROOT, `${ROOT}/**`],
      onFileChanges: (changes) => {
        calls.push([...changes]);
      },
    });
    const s = await createBashTool({
      sandbox: tracked,
      workingDirectory: ROOT,
    });
    try {
      await s.sandbox.run({ command: `mkdir -p ${ROOT}` });
      rec.drain();
      return await fn(s, rec);
    } finally {
      await s.sandbox.dispose();
    }
  }

  it('reports write for a new file', async () => {
    await withSandbox(async (s, rec) => {
      const r = await s.sandbox.run({ command: `echo hi > ${ROOT}/a.txt` });
      assert.strictEqual(r.exitCode, 0, r.stderr);
      const changes = rec.drain();
      assert.ok(
        changes.some((c) => c.op === 'write' && c.path === `${ROOT}/a.txt`),
        JSON.stringify(changes),
      );
    });
  });

  it('still reports file changes when a bounded run keeps only a prefix of the output', async () => {
    await withSandbox(async (s, rec) => {
      const r = await s.sandbox.run({
        command: `printf 0123456789; echo hi > ${ROOT}/bounded.txt`,
        maxOutputLength: 3,
      });
      assert.deepStrictEqual(
        [r.exitCode, r.stdout, r.stdoutLength],
        [0, '012', 10],
        r.stderr,
      );
      const changes = rec.drain();
      assert.ok(
        changes.some(
          (c) => c.op === 'write' && c.path === `${ROOT}/bounded.txt`,
        ),
        JSON.stringify(changes),
      );
    });
  });

  it('preserves Bash semantics through the public bash tool', async () => {
    await withSandbox(async ({ bash }) => {
      const execute = bash.execute;
      assert.ok(execute);

      const result = await execute(
        {
          command: 'values=(one two); printf \'%s\\n\' "${values[1]}"',
          reasoning: 'verify traced commands retain Bash semantics',
        },
        {
          abortSignal: undefined,
          context: {},
          messages: [],
          toolCallId: 'traced-bash-array-contract',
        },
      );

      assert.deepStrictEqual(result, {
        stdout: 'two\n',
        stderr: '',
        exitCode: 0,
      });
    });
  });

  it('reports write for a file written via writeTextFile (not just bash)', async () => {
    await withSandbox(async (s, rec) => {
      await s.sandbox.writeTextFile({
        path: `${ROOT}/via-write.txt`,
        content: 'hi',
      });
      const changes = rec.drain();
      assert.ok(
        changes.some(
          (c) => c.op === 'write' && c.path === `${ROOT}/via-write.txt`,
        ),
        JSON.stringify(changes),
      );
    });
  });

  it('reports write for writeBinaryFile and writeFile too', async () => {
    await withSandbox(async (s, rec) => {
      await s.sandbox.writeBinaryFile({
        path: `${ROOT}/via-binary.bin`,
        content: new Uint8Array([0xff]),
      });
      await s.sandbox.writeFile({
        path: `${ROOT}/via-stream.bin`,
        content: ReadableStream.from([new Uint8Array([0xfe])]),
      });

      assert.deepStrictEqual(ops(rec.drain()), [
        { op: 'write', path: `${ROOT}/via-binary.bin` },
        { op: 'write', path: `${ROOT}/via-stream.bin` },
      ]);
    });
  });

  it('reports nothing for a deleteFile that returns false, rejects, or falls outside include', async () => {
    await withSandbox(async (s, rec) => {
      await s.sandbox.run({
        command: `mkdir -p ${ROOT}/dir; touch /tmp/outside.txt`,
      });
      rec.drain();

      const missing = await s.sandbox.deleteFile({
        path: `${ROOT}/missing.txt`,
      });
      await assert.rejects(
        Promise.resolve(s.sandbox.deleteFile({ path: `${ROOT}/dir` })),
        /directory/i,
      );
      const outside = await s.sandbox.deleteFile({ path: '/tmp/outside.txt' });

      assert.strictEqual(missing, false);
      assert.strictEqual(outside, true);
      assert.deepStrictEqual(rec.drain(), []);
    });
  });

  it('reports delete for a deleteFile that removed a file, at absolute and relative paths', async () => {
    const seen: FileChange[] = [];
    const backend = await createDockerSandbox({
      ...defaults,
      dockerfile: STRACE_IMAGE,
    });

    await using tracked = await withStraceFileChanges(backend, {
      include: ['/**'],
      exclude: ['/tmp/**'],
      onFileChanges: (changes) => {
        seen.push(...changes);
      },
    });

    const base = (await tracked.run({ command: 'pwd' })).stdout.trimEnd();
    await backend.run({ command: 'touch relative.txt /absolute.txt' });

    const absolute = await tracked.deleteFile({ path: '/absolute.txt' });
    const relative = await tracked.deleteFile({ path: 'relative.txt' });

    assert.strictEqual(absolute, true);
    assert.strictEqual(relative, true);
    assert.deepStrictEqual(ops(seen), [
      { op: 'delete', path: '/absolute.txt' },
      { op: 'delete', path: `${base}/relative.txt` },
    ]);
  });

  it('reports a relative write at the session base directory', async () => {
    const seen: FileChange[] = [];
    const backend = await createDockerSandbox({
      ...defaults,
      dockerfile: STRACE_IMAGE,
    });

    await using tracked = await withStraceFileChanges(backend, {
      include: ['/workspace', '/workspace/**'],
      onFileChanges: (changes) => {
        seen.push(...changes);
      },
    });

    await tracked.writeTextFile({ path: 'rel/one.txt', content: 'x' });
    assert.deepStrictEqual(ops(seen), [
      { op: 'write', path: '/workspace/rel/one.txt' },
    ]);
  });

  it('runs a traced command in its workingDirectory with its env', async () => {
    await withSandbox(async (s, rec) => {
      const r = await s.sandbox.run({
        command: 'echo "$TRACED_VALUE" > here.txt; pwd',
        workingDirectory: ROOT,
        env: { TRACED_VALUE: 'from-env' },
      });
      assert.strictEqual(r.exitCode, 0, r.stderr);
      assert.strictEqual(r.stdout, `${ROOT}\n`);
      assert.deepStrictEqual(ops(rec.drain()), [
        { op: 'write', path: `${ROOT}/here.txt` },
      ]);
      assert.strictEqual(
        await s.sandbox.readTextFile({ path: `${ROOT}/here.txt` }),
        'from-env\n',
      );
    });
  });

  it('reports delete for rm', async () => {
    await withSandbox(async (s, rec) => {
      await s.sandbox.run({ command: `echo hi > ${ROOT}/a.txt` });
      rec.drain();
      const r = await s.sandbox.run({ command: `rm ${ROOT}/a.txt` });
      assert.strictEqual(r.exitCode, 0, r.stderr);
      assert.deepStrictEqual(ops(rec.drain()), [
        { op: 'delete', path: `${ROOT}/a.txt` },
      ]);
    });
  });

  it('reports rename for mv', async () => {
    await withSandbox(async (s, rec) => {
      await s.sandbox.run({ command: `echo hi > ${ROOT}/a.txt` });
      rec.drain();
      const r = await s.sandbox.run({
        command: `mv ${ROOT}/a.txt ${ROOT}/b.txt`,
      });
      assert.strictEqual(r.exitCode, 0, r.stderr);
      assert.ok(
        rec
          .drain()
          .some(
            (c) =>
              c.op === 'rename' &&
              c.from === `${ROOT}/a.txt` &&
              c.path === `${ROOT}/b.txt`,
          ),
      );
    });
  });

  it('reports write for mkdir', async () => {
    await withSandbox(async (s, rec) => {
      const r = await s.sandbox.run({ command: `mkdir ${ROOT}/sub` });
      assert.strictEqual(r.exitCode, 0, r.stderr);
      assert.ok(
        rec.drain().some((c) => c.op === 'write' && c.path === `${ROOT}/sub`),
      );
    });
  });

  it('drops a file written then deleted within one command', async () => {
    await withSandbox(async (s, rec) => {
      const r = await s.sandbox.run({
        command: `sh -c 'echo x > ${ROOT}/t.txt; rm ${ROOT}/t.txt'`,
      });
      assert.strictEqual(r.exitCode, 0, r.stderr);
      assert.deepStrictEqual(
        rec.drain().filter((c) => c.path === `${ROOT}/t.txt`),
        [],
      );
    });
  });

  it('excludes the trace directory from the manifest', async () => {
    await withSandbox(async (s, rec) => {
      await s.sandbox.run({ command: `echo hi > ${ROOT}/a.txt` });
      assert.ok(!rec.drain().some((c) => c.path.startsWith('/tmp/dat-trace')));
    });
  });

  it('fires onFileChanges per command with only that call’s changes', async () => {
    await withSandbox(async (s, rec) => {
      await Promise.all([
        s.sandbox.run({ command: `echo one > ${ROOT}/one.txt` }),
        s.sandbox.run({ command: `echo two > ${ROOT}/two.txt` }),
      ]);
      const paths = rec.calls.map((group) => group.map((c) => c.path));
      const isolatedOne = paths.some(
        (p) => p.includes(`${ROOT}/one.txt`) && !p.includes(`${ROOT}/two.txt`),
      );
      const isolatedTwo = paths.some(
        (p) => p.includes(`${ROOT}/two.txt`) && !p.includes(`${ROOT}/one.txt`),
      );
      assert.ok(isolatedOne, JSON.stringify(paths));
      assert.ok(isolatedTwo, JSON.stringify(paths));
    });
  });

  it('decodes octal-escaped non-ASCII filenames (café.txt)', async () => {
    await withSandbox(async (s, rec) => {
      const r = await s.sandbox.run({ command: `echo hi > ${ROOT}/café.txt` });
      assert.strictEqual(r.exitCode, 0, r.stderr);
      assert.ok(
        rec
          .drain()
          .some((c) => c.op === 'write' && c.path === `${ROOT}/café.txt`),
      );
    });
  });

  it('collapses rename-then-recreate to a single rename (no duplicate)', async () => {
    await withSandbox(async (s, rec) => {
      await s.sandbox.run({ command: `echo a > ${ROOT}/a.txt` });
      rec.drain();
      const r = await s.sandbox.run({
        command: `sh -c 'mv ${ROOT}/a.txt ${ROOT}/b.txt && echo c > ${ROOT}/b.txt'`,
      });
      assert.strictEqual(r.exitCode, 0, r.stderr);
      assert.deepStrictEqual(
        ops(rec.drain()).filter((c) => c.path === `${ROOT}/b.txt`),
        [{ op: 'rename', path: `${ROOT}/b.txt`, from: `${ROOT}/a.txt` }],
      );
    });
  });

  it('does NOT report a write for an O_RDWR open that only reads', async () => {
    await withSandbox(async (s, rec) => {
      await s.sandbox.run({ command: `printf data > ${ROOT}/db` });
      rec.drain();
      // python open(path, 'r+') is O_RDWR with no O_CREAT/O_TRUNC; reading emits
      // no write() syscall, so the fix must not record a phantom write.
      const r = await s.sandbox.run({
        command: `python3 -c "f=open('${ROOT}/db','r+'); f.read(); f.close()"`,
      });
      assert.strictEqual(r.exitCode, 0, r.stderr);
      assert.deepStrictEqual(
        rec.drain().filter((c) => c.path === `${ROOT}/db`),
        [],
      );
    });
  });

  it('reports a write when an O_RDWR open actually writes', async () => {
    await withSandbox(async (s, rec) => {
      await s.sandbox.run({ command: `printf data > ${ROOT}/db2` });
      rec.drain();
      const r = await s.sandbox.run({
        command: `python3 -c "f=open('${ROOT}/db2','r+'); f.write('x'); f.close()"`,
      });
      assert.strictEqual(r.exitCode, 0, r.stderr);
      assert.ok(
        rec.drain().some((c) => c.op === 'write' && c.path === `${ROOT}/db2`),
        'expected a write for the O_RDWR file that was written',
      );
    });
  });

  it('preserves the command exit code under strace (not masked)', async () => {
    await withSandbox(async (s) => {
      const r = await s.sandbox.run({ command: `sh -c 'exit 7'` });
      assert.strictEqual(r.exitCode, 7, r.stderr);
    });
  });

  it('exposes each tool call’s changes on its tool result (per-message aggregation via meta, hidden from the model)', async () => {
    await withSandbox(async (s) => {
      const model: MockLanguageModelV4 = new MockLanguageModelV4({
        doGenerate: async () => {
          return model.doGenerateCalls.length === 1
            ? toolCallsResponse([
                bashToolCall('c1', `echo one > ${ROOT}/agg1.txt`),
                bashToolCall('c2', `echo two > ${ROOT}/agg2.txt`),
              ])
            : stopResponse;
        },
      });

      const res = await generateText({
        model,
        tools: s.tools,
        prompt: 'go',
        stopWhen: isStepCount(2),
      });

      const aggregated = res.toolResults.flatMap((tr) => {
        assert.ok(!tr.dynamic);
        assert.strictEqual(tr.toolName, 'bash');
        return bashMetaSchema.parse(tr.output.meta).fileChanges;
      });
      assert.deepStrictEqual(aggregated.map((c) => c.path).sort(), [
        `${ROOT}/agg1.txt`,
        `${ROOT}/agg2.txt`,
      ]);
      assert.deepStrictEqual(
        toolResultOutputs(model.doGenerateCalls[1].prompt),
        [
          {
            type: 'json',
            value: { stdout: '', stderr: '', exitCode: 0 },
          },
          {
            type: 'json',
            value: { stdout: '', stderr: '', exitCode: 0 },
          },
        ],
      );
    });
  });

  it('traces spawn — change reported when the process exits', async () => {
    await withSandbox(async (s, rec) => {
      assert.strictEqual(
        typeof s.sandbox.spawn,
        'function',
        'docker sandbox should expose spawn',
      );
      const child = await s.sandbox.spawn({
        command: `echo spawned > ${ROOT}/sp.txt`,
      });
      await Promise.all([drainStream(child.stdout), drainStream(child.stderr)]);
      const info = await child.wait();
      assert.strictEqual(info.exitCode, 0);
      assert.ok(
        rec
          .drain()
          .some((c) => c.op === 'write' && c.path === `${ROOT}/sp.txt`),
      );
    });
  });

  it('feeds stdin through a traced spawn', async () => {
    await withSandbox(async (s, rec) => {
      const child = await s.sandbox.spawn({
        command: `cat > ${ROOT}/fed.txt`,
        stdin: true,
      });
      const writer = child.stdin.getWriter();
      await writer.write(new TextEncoder().encode('fed'));
      await writer.close();
      await Promise.all([drainStream(child.stdout), drainStream(child.stderr)]);

      assert.deepStrictEqual(await child.wait(), { exitCode: 0 });
      assert.strictEqual(
        await s.sandbox.readTextFile({ path: `${ROOT}/fed.txt` }),
        'fed',
      );
      assert.deepStrictEqual(ops(rec.drain()), [
        { op: 'write', path: `${ROOT}/fed.txt` },
      ]);
    });
  });

  it('rejects an aborted traced run with the abort reason, reports nothing, and sweeps its trace', async (t) => {
    await withSandbox(async (s, rec) => {
      const controller = new AbortController();
      const reason = new Error('stop');

      const events = await execEvents(testbed, s.sandbox, t.signal);
      try {
        const [command] = execsOf(events, `${ROOT}/run-late`);
        const running = Promise.resolve(
          s.sandbox.run({
            command: `echo started > ${ROOT}/run-started; sleep 10; echo late > ${ROOT}/run-late`,
            abortSignal: controller.signal,
          }),
        );
        await command.started;
        controller.abort(reason);

        await assert.rejects(running, (error) => error === reason);
        await command.ended;
        assert.strictEqual(
          await s.sandbox.stat({ path: `${ROOT}/run-late` }),
          null,
        );
      } finally {
        events.destroy();
      }
      assert.deepStrictEqual(rec.drain(), []);
      // The sweep is fire-and-forget, so absorb it with a wait.
      await waitFor(
        async () =>
          assert.deepStrictEqual(
            await s.sandbox.listDirectory({ path: '/tmp/dat-trace' }),
            [],
          ),
        { signal: t.signal },
      );
    });
  });

  it('stops a traced spawn on kill and on abort, and still sweeps its traces', async (t) => {
    await withSandbox(async (s) => {
      const controller = new AbortController();
      const reason = new Error('stop');
      const command = (name: string) =>
        `echo started; sleep 10; echo late > ${ROOT}/${name}-late`;

      const events = await execEvents(testbed, s.sandbox, t.signal);
      try {
        const [abortedExec, killedExec] = execsOf(
          events,
          `${ROOT}/aborted-late`,
          `${ROOT}/killed-late`,
        );
        const aborted = await s.sandbox.spawn({
          command: command('aborted'),
          abortSignal: controller.signal,
        });
        assert.strictEqual(await readFirstChunk(aborted.stdout), 'started\n');
        controller.abort(reason);
        await assert.rejects(
          Promise.resolve(aborted.wait()),
          (error) => error === reason,
        );

        const killed = await s.sandbox.spawn({ command: command('killed') });
        assert.strictEqual(await readFirstChunk(killed.stdout), 'started\n');
        await killed.kill();
        await killed.kill();
        assert.notStrictEqual((await killed.wait()).exitCode, 0);

        await Promise.all([abortedExec.ended, killedExec.ended]);
        assert.strictEqual(
          await s.sandbox.stat({ path: `${ROOT}/aborted-late` }),
          null,
        );
        assert.strictEqual(
          await s.sandbox.stat({ path: `${ROOT}/killed-late` }),
          null,
        );
      } finally {
        events.destroy();
      }
      // The sweep is fire-and-forget, so absorb it with a wait.
      await waitFor(
        async () =>
          assert.deepStrictEqual(
            await s.sandbox.listDirectory({ path: '/tmp/dat-trace' }),
            [],
          ),
        { signal: t.signal },
      );
    });
  });

  it('drops changes matching an exclude glob (e.g. uploaded skills) but keeps siblings', async () => {
    const seen: FileChange[] = [];
    const backend = await createDockerSandbox({
      ...defaults,
      dockerfile: STRACE_IMAGE,
    });
    const tracked = await withStraceFileChanges(backend, {
      include: [ROOT, `${ROOT}/**`],
      exclude: ['**/skills/**'],
      onFileChanges: (changes) => {
        seen.push(...changes);
      },
    });
    const s = await createBashTool({
      sandbox: tracked,
      workingDirectory: ROOT,
    });
    try {
      await s.sandbox.run({ command: `mkdir -p ${ROOT}/skills` });
      seen.length = 0;
      const r = await s.sandbox.run({
        command: `sh -c 'echo a > ${ROOT}/skills/SKILL.md; echo b > ${ROOT}/keep.txt'`,
      });
      assert.strictEqual(r.exitCode, 0, r.stderr);
      const paths = seen.map((c) => c.path);
      assert.ok(
        paths.includes(`${ROOT}/keep.txt`),
        `included sibling must be reported: ${JSON.stringify(paths)}`,
      );
      assert.ok(
        !paths.some((p) => p.includes('/skills/')),
        `excluded skills writes must be dropped: ${JSON.stringify(paths)}`,
      );
    } finally {
      await s.sandbox.dispose();
    }
  });

  it('returns the traced changes and an after-hook’s metadata together on the tool result', async () => {
    const backend = await createDockerSandbox({
      ...defaults,
      dockerfile: STRACE_IMAGE,
    });
    await using tracked = await withStraceFileChanges(backend, {
      include: [ROOT, `${ROOT}/**`],
    });
    const { bash } = await createBashTool({
      sandbox: tracked,
      workingDirectory: ROOT,
      onAfterBashCall: () => ({ meta: { source: 'hook' } }),
    });
    const model: MockLanguageModelV4 = new MockLanguageModelV4({
      doGenerate: async () => {
        return model.doGenerateCalls.length === 1
          ? toolCallsResponse([
              bashToolCall('merge', `echo merged > ${ROOT}/merged.txt`),
            ])
          : stopResponse;
      },
    });

    const res = await generateText({
      model,
      tools: { bash },
      prompt: 'go',
      stopWhen: isStepCount(2),
    });

    const toolResult = res.toolResults.at(0);
    assert.ok(toolResult);
    assert.ok(!toolResult.dynamic);
    assert.strictEqual(toolResult.toolName, 'bash');
    assert.deepStrictEqual(
      bashMetaSchema
        .parse(toolResult.output.meta)
        .fileChanges.map(({ op, path }) => ({
          op,
          path,
        })),
      [{ op: 'write', path: `${ROOT}/merged.txt` }],
    );
    assert.strictEqual(toolResult.output.meta?.source, 'hook');
  });
});

describe('onFileChanges failure handling (docker backend)', () => {
  const ROOT = `/iso-${process.pid}`;

  const throwBoom = () => {
    throw new Error('boom');
  };

  // A caller-defined BashException with a distinctive format(); if it reaches the
  // result, the caller controlled it (nothing else produces exitCode 42).
  class RejectChange extends BashException {
    format(): CommandResult {
      return {
        stdout: '',
        stderr: `rejected: ${this.message}\n`,
        exitCode: 42,
      };
    }
  }

  it('renders a thrown BashException via the caller’s own format(), and still runs the command', async () => {
    const errors: unknown[] = [];
    const backend = await createDockerSandbox({
      ...defaults,
      dockerfile: STRACE_IMAGE,
    });
    await backend.run({ command: `mkdir -p ${ROOT}` });
    const tracked = await withStraceFileChanges(backend, {
      include: [ROOT, `${ROOT}/**`],
      onFileChanges: () => {
        throw new RejectChange('no writes allowed');
      },
      onError: (error) => void errors.push(error),
    });
    const s = await createBashTool({
      sandbox: tracked,
      workingDirectory: ROOT,
    });
    try {
      const r = await s.sandbox.run({ command: `echo hi > ${ROOT}/a.txt` });
      assert.strictEqual(r.stdout, '');
      assert.strictEqual(r.stderr, 'rejected: no writes allowed\n');
      assert.strictEqual(r.exitCode, 42);
      const { fileChanges: changes } = bashMetaSchema.parse(r.meta);
      assert.deepStrictEqual(
        changes.map(({ op, path }) => ({ op, path })),
        [{ op: 'write', path: `${ROOT}/a.txt` }],
      );
      // onError is spawn-only — the command path never reaches it.
      assert.strictEqual(errors.length, 0);

      // The command itself still ran — reading a.txt (no write → no throw)
      // confirms the side effect landed despite the failed tool result.
      const read = await s.sandbox.run({ command: `cat ${ROOT}/a.txt` });
      assert.strictEqual(read.exitCode, 0, read.stderr);
      assert.match(read.stdout, /hi/);
    } finally {
      await s.sandbox.dispose();
    }
  });

  it('rejects createBashTool with the veto when onFileChanges vetoes its mkdir', async () => {
    await using backend = await createDockerSandbox({
      ...defaults,
      dockerfile: STRACE_IMAGE,
    });

    const tracked = await withStraceFileChanges(backend, {
      include: [ROOT, `${ROOT}/**`],
      onFileChanges: () => {
        throw new RejectChange('no writes');
      },
    });

    await assert.rejects(
      createBashTool({ sandbox: tracked, workingDirectory: ROOT }),
      (error: Error) => {
        assert.match(error.message, /rejected: no writes/);
        return true;
      },
    );
    assert.strictEqual((await backend.stat({ path: ROOT }))?.type, 'directory');
  });

  it('keeps the tool setup from onFileChanges when it excludes the working directory', async () => {
    const seen: FileChange[] = [];

    await using backend = await createDockerSandbox({
      ...defaults,
      dockerfile: STRACE_IMAGE,
    });

    const tracked = await withStraceFileChanges(backend, {
      include: [ROOT, `${ROOT}/**`],
      exclude: [ROOT],
      onFileChanges: (changes) => {
        seen.push(...changes);
        throw new RejectChange('no writes');
      },
    });

    await createBashTool({ sandbox: tracked, workingDirectory: ROOT });

    assert.deepStrictEqual(seen, []);
    assert.strictEqual((await backend.stat({ path: ROOT }))?.type, 'directory');
  });

  it('fails the tool call when onFileChanges throws a plain Error (and does not reach onError)', async () => {
    const errors: unknown[] = [];
    const backend = await createDockerSandbox({
      ...defaults,
      dockerfile: STRACE_IMAGE,
    });
    await backend.run({ command: `mkdir -p ${ROOT}` });
    const tracked = await withStraceFileChanges(backend, {
      include: [ROOT, `${ROOT}/**`],
      onFileChanges: throwBoom,
      onError: (error) => void errors.push(error),
    });
    const s = await createBashTool({
      sandbox: tracked,
      workingDirectory: ROOT,
    });
    try {
      // A non-BashException isn't caught up the chain, so the call rejects.
      await assert.rejects(
        async () => s.sandbox.run({ command: `echo hi > ${ROOT}/b.txt` }),
        /boom/,
      );
      assert.strictEqual(errors.length, 0);

      const read = await s.sandbox.run({ command: `cat ${ROOT}/b.txt` });
      assert.strictEqual(read.exitCode, 0, read.stderr);
      assert.match(read.stdout, /hi/);
    } finally {
      await s.sandbox.dispose();
    }
  });

  it('propagates a throwing onFileChanges out of sandbox.writeTextFile (post-hoc gate)', async () => {
    const backend = await createDockerSandbox({
      ...defaults,
      dockerfile: STRACE_IMAGE,
    });
    await backend.run({ command: `mkdir -p ${ROOT}` });
    const tracked = await withStraceFileChanges(backend, {
      include: [ROOT, `${ROOT}/**`],
      onFileChanges: throwBoom,
    });
    const s = await createBashTool({
      sandbox: tracked,
      workingDirectory: ROOT,
    });
    try {
      // The sandbox method itself rejects; the writeFile TOOL wraps this (next
      // test). A plain Error has no format(), so it simply propagates.
      await assert.rejects(
        async () =>
          s.sandbox.writeTextFile({
            path: `${ROOT}/blocked.txt`,
            content: 'x',
          }),
        /boom/,
      );
      // Post-hoc gate, same as the bash path: the write already landed.
      const read = await s.sandbox.run({ command: `cat ${ROOT}/blocked.txt` });
      assert.strictEqual(read.exitCode, 0, read.stderr);
      assert.match(read.stdout, /x/);
    } finally {
      await s.sandbox.dispose();
    }
  });

  it('renders a thrown BashException as the writeFile tool RESULT (not a rejected call)', async () => {
    const backend = await createDockerSandbox({
      ...defaults,
      dockerfile: STRACE_IMAGE,
    });
    await backend.run({ command: `mkdir -p ${ROOT}` });
    const tracked = await withStraceFileChanges(backend, {
      include: [ROOT, `${ROOT}/**`],
      onFileChanges: () => {
        throw new RejectChange('no writes allowed');
      },
    });
    const s = await createBashTool({
      sandbox: tracked,
      workingDirectory: ROOT,
    });
    try {
      const model: MockLanguageModelV4 = new MockLanguageModelV4({
        doGenerate: toolCallsResponse([
          writeFileToolCall('w1', `${ROOT}/blocked.json`, 'x'),
        ]),
      });

      const res = await generateText({
        model,
        tools: s.tools,
        prompt: 'go',
        stopWhen: isStepCount(1),
      });

      // The model sees a failed RESULT (the caller's format()), not a thrown
      // tool call.
      const result = res.toolResults.at(0);
      assert.ok(result);
      assert.ok(!result.dynamic);
      assert.strictEqual(result.toolName, 'writeFile');
      const { output } = result;
      assert.ok('exitCode' in output);
      assert.strictEqual(output.exitCode, 42);
      assert.match(output.stderr, /rejected: no writes allowed/);
    } finally {
      await s.sandbox.dispose();
    }
  });

  it('surfaces the caller’s BashException format() to the model on its tool result', async () => {
    const backend = await createDockerSandbox({
      ...defaults,
      dockerfile: STRACE_IMAGE,
    });
    await backend.run({ command: `mkdir -p ${ROOT}` });
    const tracked = await withStraceFileChanges(backend, {
      include: [ROOT, `${ROOT}/**`],
      onFileChanges: () => {
        throw new RejectChange('no writes allowed');
      },
    });
    const s = await createBashTool({
      sandbox: tracked,
      workingDirectory: ROOT,
    });
    try {
      const model: MockLanguageModelV4 = new MockLanguageModelV4({
        doGenerate: async () => {
          return model.doGenerateCalls.length === 1
            ? toolCallsResponse([bashToolCall('c1', `echo hi > ${ROOT}/r.txt`)])
            : stopResponse;
        },
      });

      const res = await generateText({
        model,
        tools: s.tools,
        prompt: 'go',
        stopWhen: isStepCount(2),
      });

      const result = res.toolResults.at(0);
      assert.ok(result);
      assert.ok(!result.dynamic);
      assert.strictEqual(result.toolName, 'bash');
      const { output } = result;
      assert.strictEqual(output.exitCode, 42);
      assert.match(output.stderr, /rejected: no writes allowed/);
      assert.deepStrictEqual(
        bashMetaSchema
          .parse(output.meta)
          .fileChanges.map(({ op, path }) => ({ op, path })),
        [{ op: 'write', path: `${ROOT}/r.txt` }],
      );
      assert.deepStrictEqual(
        toolResultOutputs(model.doGenerateCalls[1].prompt),
        [
          {
            type: 'json',
            value: {
              stdout: '',
              stderr: 'rejected: no writes allowed\n',
              exitCode: 42,
            },
          },
        ],
      );
    } finally {
      await s.sandbox.dispose();
    }
  });

  it('still removes the per-command trace file when onFileChanges throws', async () => {
    const backend = await createDockerSandbox({
      ...defaults,
      dockerfile: STRACE_IMAGE,
    });
    await backend.run({ command: `mkdir -p ${ROOT}` });
    const tracked = await withStraceFileChanges(backend, {
      include: [ROOT, `${ROOT}/**`],
      onFileChanges: throwBoom,
    });
    const s = await createBashTool({
      sandbox: tracked,
      workingDirectory: ROOT,
    });
    try {
      // ls runs under strace too, so its own in-flight trace file is always
      // present (count 1). A leak from the throwing command would push this to
      // ≥2. removeTrace is fire-and-forget, so poll to absorb the async rm.
      const countTraces = async (): Promise<number> => {
        const r = await s.sandbox.run({
          command: `sh -c 'ls /tmp/dat-trace 2>/dev/null | grep -c "\\.strace$" || true'`,
        });
        return Number(r.stdout.trim());
      };
      // A plain Error from onFileChanges rejects the run; its trace must still
      // be swept.
      await assert.rejects(
        async () => s.sandbox.run({ command: `echo hi > ${ROOT}/leak.txt` }),
        /boom/,
      );
      let count = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 20 && count > 1; i++) {
        count = await countTraces();
      }
      assert.ok(count <= 1, `expected ≤1 trace file, saw ${count}`);
    } finally {
      await s.sandbox.dispose();
    }
  });

  it('isolates a throwing onFileChanges on the spawn path (exit still resolves)', async () => {
    const errors: unknown[] = [];
    const backend = await createDockerSandbox({
      ...defaults,
      dockerfile: STRACE_IMAGE,
    });
    await backend.run({ command: `mkdir -p ${ROOT}` });
    const tracked = await withStraceFileChanges(backend, {
      include: [ROOT, `${ROOT}/**`],
      onFileChanges: throwBoom,
      onError: (error) => void errors.push(error),
    });
    const s = await createBashTool({
      sandbox: tracked,
      workingDirectory: ROOT,
    });
    try {
      assert.strictEqual(
        typeof s.sandbox.spawn,
        'function',
        'docker sandbox should expose spawn',
      );
      const child = await s.sandbox.spawn({
        command: `echo hi > ${ROOT}/sp.txt`,
      });
      await Promise.all([drainStream(child.stdout), drainStream(child.stderr)]);
      const info = await child.wait();
      assert.strictEqual(info.exitCode, 0);
      // Spawn is onError's only signal — the isolated throw landed here.
      assert.strictEqual(errors.length, 1);
      const [error] = errors;
      assert.ok(Error.isError(error));
      assert.match(error.message, /boom/);
    } finally {
      await s.sandbox.dispose();
    }
  });

  it('keeps the spawn exit resolving even when onError itself throws', async () => {
    const backend = await createDockerSandbox({
      ...defaults,
      dockerfile: STRACE_IMAGE,
    });
    await backend.run({ command: `mkdir -p ${ROOT}` });
    const tracked = await withStraceFileChanges(backend, {
      include: [ROOT, `${ROOT}/**`],
      onFileChanges: throwBoom,
      onError: () => {
        throw new Error('onError exploded');
      },
    });
    const s = await createBashTool({
      sandbox: tracked,
      workingDirectory: ROOT,
    });
    try {
      assert.strictEqual(
        typeof s.sandbox.spawn,
        'function',
        'docker sandbox should expose spawn',
      );
      const child = await s.sandbox.spawn({
        command: `echo hi > ${ROOT}/sp-err.txt`,
      });
      await Promise.all([drainStream(child.stdout), drainStream(child.stderr)]);
      // onError throws inside collectSpawn's catch; the isolation boundary must
      // swallow it so the exit still resolves rather than reject.
      const info = await child.wait();
      assert.strictEqual(info.exitCode, 0);
    } finally {
      await s.sandbox.dispose();
    }
  });
});

// trace-unparseable only manifests when strace runs under a non-native
// (emulated) arch. On an arm64 host `--platform linux/amd64` runs under
// emulation and garbles the trace; on an amd64 host that platform is native and
// the probe would pass, so the case is only reproducible — and only asserted —
// on arm64.

describe('selfTestStrace (in-container)', () => {
  it('reports OK on a real strace-capable container', async () => {
    await using backend = await createDockerSandbox({
      ...defaults,
      dockerfile: NODE_STRACE_IMAGE,
    });

    const result = await runProbe(backend);
    assert.strictEqual(result.stdout.trim(), 'OK', result.stderr);
  });

  it('reports strace-missing when strace is absent', async () => {
    await using backend = await createDockerSandbox({
      ...defaults,
      image: NODE_BASE,
    });

    const result = await runProbe(backend);
    assert.strictEqual(
      result.stdout.trim(),
      'REASON:strace-missing',
      result.stderr,
    );
  });

  it('reports ptrace-blocked when ptrace is denied', async () => {
    // Real ptrace denial: a default-allow seccomp profile that errnos `ptrace`,
    // so strace's PTRACE_TRACEME fails exactly as a hardened runtime would.
    const seccomp = JSON.stringify({
      defaultAction: 'SCMP_ACT_ALLOW',
      syscalls: [{ names: ['ptrace'], action: 'SCMP_ACT_ERRNO', errnoRet: 1 }],
    });

    await using backend = await createDockerSandbox({
      ...defaults,
      dockerfile: NODE_STRACE_IMAGE,
      container: {
        ...defaults.container,
        HostConfig: { SecurityOpt: [`seccomp=${seccomp}`] },
      },
    });

    const result = await runProbe(backend);
    assert.strictEqual(
      result.stdout.trim(),
      'REASON:ptrace-blocked',
      result.stderr,
    );
  });

  it('reports trace-unparseable under an emulated arch', async (t) => {
    const { Architecture } = await (await testbed.client()).info();
    if (Architecture !== 'arm64' && Architecture !== 'aarch64') {
      t.skip('The Docker engine runs amd64 natively');
      return;
    }
    // amd64 under emulation on an arm64 host: strace runs but the trace is
    // garbled (qemu renders syscalls as raw `syscall_0x…`), which the parser
    // rejects.

    await using backend = await createDockerSandbox({
      ...defaults,
      dockerfile: NODE_STRACE_IMAGE,
      platform: 'linux/amd64',
    });

    const result = await runProbe(backend);
    assert.strictEqual(
      result.stdout.trim(),
      'REASON:trace-unparseable',
      result.stderr,
    );
  });
});
