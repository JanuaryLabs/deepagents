import type { LanguageModelV4Prompt } from '@ai-sdk/provider';
import type { ToolResultOutput } from '@ai-sdk/provider-utils';
import { TemporaryFiles } from '@zukhruf/fs';
import { InvalidArgumentError, asSchema, generateText, isStepCount } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { InMemoryFs, MountableFs, OverlayFs } from 'just-bash';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';

import {
  BashException,
  type BashToolInput,
  type CommandResult,
  type ReadFileTool,
  type ReadFileToolInput,
  type WrappedBashTool,
  createBashTool,
} from '@deepagents/sandbox';
import { createVirtualSandbox } from '@deepagents/sandbox/virtual';

import { usage } from '../src/testing/usage.fixture.ts';

// typescript-eslint's no-deprecated reports `type` in a literal whose
// contextual type is the whole content union, whose file-data and image-data
// members are deprecated, so each file part names its own member.
type FileContent = Extract<
  Extract<ToolResultOutput, { type: 'content' }>['value'][number],
  { type: 'file' }
>;

const temporaryFiles = new TemporaryFiles();

function executionOptions(toolCallId: string) {
  return {
    abortSignal: undefined,
    context: {},
    messages: [],
    toolCallId,
  };
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === 'object' && value !== null && Symbol.asyncIterator in value
  );
}

async function executeBash(
  bash: WrappedBashTool,
  input: BashToolInput,
  toolCallId: string,
): Promise<CommandResult> {
  const execute = bash.execute;
  assert.ok(execute);
  const result = await execute(input, executionOptions(toolCallId));
  if (isAsyncIterable(result)) assert.fail('expected a buffered bash result');
  return result;
}

async function executeReadFile(
  readFile: ReadFileTool,
  input: ReadFileToolInput,
  toolCallId: string,
): Promise<ToolResultOutput> {
  const execute = readFile.execute;
  assert.ok(execute);
  const result = await execute(input, executionOptions(toolCallId));
  if (isAsyncIterable(result)) assert.fail('expected a buffered file result');
  return result;
}

function toolResultOutputs(prompt: LanguageModelV4Prompt) {
  return prompt.flatMap((message) =>
    message.role === 'tool'
      ? message.content
          .filter((part) => part.type === 'tool-result')
          .map((part) => part.output)
      : [],
  );
}

describe('bash toolkit', () => {
  it('uploads dotfiles and lets inline files override directory files', async () => {
    await using source = await temporaryFiles.directory(
      'deepagents-bash-tool-',
    );
    await writeFile(join(source.path, '.env'), 'MODE=test');
    await writeFile(join(source.path, 'shared.txt'), 'from directory');

    const { tools } = await createBashTool({
      sandbox: await createVirtualSandbox({ fs: new InMemoryFs() }),
      files: { 'shared.txt': 'from inline files' },
      uploadDirectory: { source: source.path, include: '**/*' },
    });

    assert.deepStrictEqual(
      await executeReadFile(
        tools.readFile,
        { path: '.env' },
        'read-uploaded-dotfile',
      ),
      {
        type: 'text',
        value: 'MODE=test',
      },
    );
    assert.deepStrictEqual(
      await executeReadFile(
        tools.readFile,
        { path: 'shared.txt' },
        'read-overridden-file',
      ),
      { type: 'text', value: 'from inline files' },
    );
  });

  it('applies the upload filter before enforcing the file limit', async () => {
    await using source = await temporaryFiles.directory(
      'deepagents-bash-tool-',
    );
    await writeFile(join(source.path, 'included.txt'), 'included');
    await writeFile(join(source.path, 'excluded.log'), 'excluded');

    const { tools } = await createBashTool({
      sandbox: await createVirtualSandbox({ fs: new InMemoryFs() }),
      uploadDirectory: { source: source.path, include: '**/*.txt' },
      maxFiles: 1,
    });
    assert.deepStrictEqual(
      await executeReadFile(
        tools.readFile,
        { path: 'included.txt' },
        'read-included-file',
      ),
      { type: 'text', value: 'included' },
    );
    await assert.rejects(
      executeReadFile(
        tools.readFile,
        { path: 'excluded.log' },
        'read-excluded-file',
      ),
      /File not found: excluded\.log/,
    );
  });

  it('rejects an over-limit upload before writing any files', async () => {
    await using source = await temporaryFiles.directory(
      'deepagents-bash-tool-',
    );
    await writeFile(join(source.path, 'first.txt'), 'first');
    await writeFile(join(source.path, 'second.txt'), 'second');
    const sandbox = await createVirtualSandbox({ fs: new InMemoryFs() });

    await assert.rejects(
      createBashTool({
        sandbox,
        uploadDirectory: { source: source.path },
        maxFiles: 1,
      }),
      /2 files exceeds the limit of 1/,
    );
    assert.strictEqual(await sandbox.stat({ path: 'first.txt' }), null);
    assert.strictEqual(await sandbox.stat({ path: 'second.txt' }), null);
  });

  it('keeps tee capture files under the established bash-tool directory', async () => {
    const sandbox = await createVirtualSandbox({ fs: new InMemoryFs() });
    const { bash } = await createBashTool({
      sandbox,
      workingDirectory: '/workspace',
      experimentalTeeTransform: true,
    });
    const result = await executeBash(
      bash,
      {
        command: "printf 'first\\nsecond\\n' | tail -1",
        reasoning: 'capture the complete pipeline output',
      },
      'capture-pipeline-output',
    );

    assert.strictEqual(result.stdout.trim(), 'second');
    assert.strictEqual(
      (await sandbox.stat({ path: '/tmp/bash-tool' }))?.type,
      'directory',
    );
    const teeFiles = result.teeFiles ?? [];
    assert.notStrictEqual(teeFiles.length, 0);
    assert.ok(
      teeFiles.every(({ stdoutFile }) =>
        stdoutFile.startsWith('/tmp/bash-tool/'),
      ),
    );
  });

  it('captures full intermediate output in the virtual sandbox', async () => {
    const { bash, tools } = await createBashTool({
      sandbox: await createVirtualSandbox({ fs: new InMemoryFs() }),
      experimentalTeeTransform: true,
    });

    const result = await executeBash(
      bash,
      {
        command: "printf 'first\\nsecond\\n' | tail -1",
        reasoning: 'retain output before tail truncates it',
      },
      'capture-virtual-pipeline',
    );
    assert.strictEqual(result.stdout.trim(), 'second');
    assert.ok(result.teeFiles?.[0]);
    assert.deepStrictEqual(
      await executeReadFile(
        tools.readFile,
        { path: result.teeFiles[0].stdoutFile },
        'read-captured-pipeline',
      ),
      { type: 'text', value: 'first\nsecond\n' },
    );
  });

  it('runs hooks around truncated output and returns their metadata', async () => {
    const sandbox = await createVirtualSandbox({ fs: new InMemoryFs() });
    const { bash } = await createBashTool({
      sandbox,
      workingDirectory: '/workspace',
      maxOutputLength: 3,
      onBeforeBashCall: ({ command }) => ({
        command: command.replace('draft', 'final'),
      }),
      onAfterBashCall: ({ command, result }) => {
        assert.strictEqual(
          command,
          'printf 123456; printf abcdef >&2; echo final > ran.txt',
        );
        assert.strictEqual(
          result.stdout,
          '123\n[Output truncated: 3 characters omitted.]',
        );
        assert.strictEqual(
          result.stderr,
          'abc\n[Output truncated: 3 characters omitted.]',
        );
        return {
          result: {
            stdout: 'hooked\n',
            stderr: 'hooked error\n',
            exitCode: 7,
          },
          meta: { formattedSql: 'SELECT 1', source: 'hook' },
        };
      },
    });
    const model: MockLanguageModelV4 = new MockLanguageModelV4({
      doGenerate: async () => {
        return model.doGenerateCalls.length === 1
          ? {
              finishReason: { unified: 'tool-calls' as const, raw: undefined },
              usage,
              content: [
                {
                  type: 'tool-call' as const,
                  toolCallId: 'run-hooks',
                  toolName: 'bash',
                  input: JSON.stringify({
                    command:
                      'printf 123456; printf abcdef >&2; echo draft > ran.txt',
                    reasoning: 'exercise both hooks',
                  }),
                },
              ],
              warnings: [],
            }
          : {
              finishReason: { unified: 'stop' as const, raw: undefined },
              usage,
              content: [{ type: 'text' as const, text: 'done' }],
              warnings: [],
            };
      },
    });

    const generated = await generateText({
      model,
      tools: { bash },
      prompt: 'run the command',
      stopWhen: isStepCount(2),
    });
    const result = generated.steps[0].toolResults[0].output;

    assert.strictEqual(
      await sandbox.readTextFile({ path: '/workspace/ran.txt' }),
      'final\n',
    );
    assert.deepStrictEqual(result, {
      stdout: 'hooked\n',
      stderr: 'hooked error\n',
      exitCode: 7,
      meta: { formattedSql: 'SELECT 1', source: 'hook' },
    });
    assert.deepStrictEqual(toolResultOutputs(model.doGenerateCalls[1].prompt), [
      {
        type: 'json',
        value: {
          stdout: 'hooked\n',
          stderr: 'hooked error\n',
          exitCode: 7,
        },
      },
    ]);
  });

  it('returns a BashException from onBeforeBashCall as the tool result without running the command', async () => {
    class Blocked extends BashException {
      format(): CommandResult {
        return { stdout: '', stderr: `${this.message}\n`, exitCode: 9 };
      }
    }
    const fs = new InMemoryFs();
    const { bash } = await createBashTool({
      sandbox: await createVirtualSandbox({ fs }),
      workingDirectory: '/workspace',
      onBeforeBashCall: () => {
        throw new Blocked('command blocked');
      },
    });

    const result = await executeBash(
      bash,
      { command: 'echo ran > ran.txt', reasoning: 'hit the hook refusal' },
      'hook-refused',
    );

    assert.deepStrictEqual(result, {
      stdout: '',
      stderr: 'command blocked\n',
      exitCode: 9,
    });
    assert.strictEqual(await fs.exists('/workspace/ran.txt'), false);
  });

  it('rejects the tool call when onBeforeBashCall throws an error that is not a BashException', async () => {
    const { bash } = await createBashTool({
      sandbox: await createVirtualSandbox({ fs: new InMemoryFs() }),
      onBeforeBashCall: () => {
        throw new Error('hook crashed');
      },
    });

    await assert.rejects(
      executeBash(
        bash,
        { command: 'true', reasoning: 'hit the hook crash' },
        'hook-crashed',
      ),
      /hook crashed/,
    );
  });
});

describe('session-backed toolkit', () => {
  it('rejects with stderr when the working directory cannot be created', async () => {
    await using source = await temporaryFiles.directory(
      'deepagents-bash-tool-',
    );
    const fs = new MountableFs({
      base: new InMemoryFs(),
      mounts: [
        {
          mountPoint: '/readonly',
          filesystem: new OverlayFs({
            root: source.path,
            mountPoint: '/',
            readOnly: true,
          }),
        },
      ],
    });

    await assert.rejects(
      createBashTool({
        sandbox: await createVirtualSandbox({ fs }),
        workingDirectory: '/readonly/work',
      }),
      /Failed to create working directory: .*(EROFS|read-only)/s,
    );
  });

  it('creates the working directory once and starts every command in it', async () => {
    const { bash, sandbox } = await createBashTool({
      sandbox: await createVirtualSandbox({ fs: new InMemoryFs() }),
      workingDirectory: '/deep/work',
    });

    const created = await sandbox.stat({ path: '/deep/work' });
    const first = await executeBash(
      bash,
      { command: 'pwd; cd /tmp', reasoning: 'leave the directory' },
      'first',
    );
    const second = await executeBash(
      bash,
      { command: 'pwd', reasoning: 'check the next command' },
      'second',
    );
    await sandbox.run({ command: 'rm -rf /deep/work' });
    await executeBash(
      bash,
      { command: 'true', reasoning: 'run after the directory is gone' },
      'third',
    );

    assert.strictEqual(created?.type, 'directory');
    assert.strictEqual(first.stdout, '/deep/work\n');
    assert.strictEqual(second.stdout, '/deep/work\n');
    assert.strictEqual(await sandbox.stat({ path: '/deep/work' }), null);
  });

  it('runs commands in the sandbox directory when no working directory is given', async () => {
    await using backend = await createVirtualSandbox({ fs: new InMemoryFs() });
    const { stdout: ownDirectory } = await backend.run({ command: 'pwd' });

    const { bash, sandbox } = await createBashTool({ sandbox: backend });
    const result = await executeBash(
      bash,
      { command: 'pwd', reasoning: 'find the starting directory' },
      'pwd',
    );

    assert.strictEqual(result.stdout, ownDirectory);
    const description = z.string().parse(bash.description);
    assert.match(
      description,
      /^Run Bash commands in the sandbox\. Commands run in the sandbox's default working directory\. /,
    );
    assert.ok(description.includes(backend.description));
    assert.doesNotMatch(description, /\/workspace|Every command starts in/);
    assert.strictEqual(await sandbox.stat({ path: '/workspace' }), null);
  });

  it('resolves uploads and file tools against the sandbox directory when no working directory is given', async () => {
    await using source = await temporaryFiles.directory(
      'deepagents-bash-tool-',
    );
    await writeFile(join(source.path, 'from-disk.txt'), 'from disk');
    await using backend = await createVirtualSandbox({ fs: new InMemoryFs() });
    const { stdout } = await backend.run({ command: 'pwd' });
    const ownDirectory = stdout.trim();

    const { bash, tools, sandbox } = await createBashTool({
      sandbox: backend,
      files: {
        'uploaded/inline.txt': 'from inline',
        '/elsewhere/uploaded.txt': 'absolute upload',
      },
      uploadDirectory: { source: source.path },
    });
    const write = tools.writeFile.execute;
    assert.ok(write);
    await write(
      { path: 'notes/written.txt', content: 'from write tool' },
      executionOptions('write-relative'),
    );
    await write(
      { path: '/elsewhere/written.txt', content: 'absolute write' },
      executionOptions('write-absolute'),
    );
    await sandbox.writeTextFile({
      path: `${ownDirectory}/from-session.txt`,
      content: 'from session',
    });

    const relativeToPwd = await executeBash(
      bash,
      {
        command:
          'cat uploaded/inline.txt from-disk.txt notes/written.txt /elsewhere/uploaded.txt',
        reasoning: 'read every file relative to the starting directory',
      },
      'cat-relative',
    );

    assert.strictEqual(
      relativeToPwd.stdout,
      'from inlinefrom diskfrom write toolabsolute upload',
    );
    assert.strictEqual(
      await sandbox.readTextFile({
        path: `${ownDirectory}/uploaded/inline.txt`,
      }),
      'from inline',
    );
    assert.strictEqual(
      await sandbox.readTextFile({ path: 'notes/written.txt' }),
      'from write tool',
    );
    assert.strictEqual(
      await sandbox.readTextFile({ path: '/elsewhere/written.txt' }),
      'absolute write',
    );
    assert.deepStrictEqual(
      await executeReadFile(
        tools.readFile,
        { path: 'from-session.txt' },
        'read-relative',
      ),
      { type: 'text', value: 'from session' },
    );
    assert.deepStrictEqual(
      await executeReadFile(
        tools.readFile,
        { path: '/elsewhere/uploaded.txt' },
        'read-absolute',
      ),
      { type: 'text', value: 'absolute upload' },
    );
  });

  it('describes the sandbox in AI SDK wording without probing it at creation', async () => {
    const backend = await createVirtualSandbox({ fs: new InMemoryFs() });
    const commands: string[] = [];
    const run = backend.run.bind(backend);
    Object.assign(backend, {
      run: (options: Parameters<typeof run>[0]) => {
        commands.push(options.command);
        return run(options);
      },
    });

    const { bash } = await createBashTool({
      sandbox: backend,
      workingDirectory: '/workspace',
      files: { 'data.json': '{}' },
      extraInstructions: 'Prefer small commands.',
    });

    const description = z.string().parse(bash.description);
    assert.match(
      description,
      /^Run Bash commands in the sandbox\. Every command starts in \/workspace\./,
    );
    assert.ok(description.includes(backend.description));
    assert.ok(description.includes('Prefer small commands.'));
    assert.match(description, /"reasoning"/);
    assert.doesNotMatch(
      description,
      /Available tools|Available files|Common operations|data\.json/,
    );
    assert.doesNotMatch(commands.join('\n'), /\bls\b/);
  });

  it('gives the model the exact bash description in both working-directory modes', async () => {
    const backend = await createVirtualSandbox({ fs: new InMemoryFs() });
    const commonText =
      'Use ls to discover files and commands such as cat, grep, sort, awk, and jq to inspect and transform them. ' +
      'Pipes and redirections are supported. Returns stdout, stderr, and exitCode; long output is truncated.';
    const reasoningText =
      'Every bash tool call must include a brief non-empty "reasoning" input explaining why the command is needed.';

    const { bash: inDirectory } = await createBashTool({
      sandbox: backend,
      workingDirectory: '/workspace',
      extraInstructions: 'Prefer small commands.',
      experimentalTeeTransform: true,
    });
    const { bash: inDefault } = await createBashTool({ sandbox: backend });

    assert.strictEqual(
      inDirectory.description,
      `Run Bash commands in the sandbox. Every command starts in /workspace. ${commonText}\n` +
        `${backend.description}\n\n` +
        'Pipeline stdout is captured under /tmp/bash-tool/. Use the returned teeFiles paths to inspect full intermediate output.\n\n' +
        `Prefer small commands.\n\n${reasoningText}`,
    );
    assert.strictEqual(
      inDefault.description,
      `Run Bash commands in the sandbox. Commands run in the sandbox's default working directory. ${commonText}\n` +
        `${backend.description}\n\n${reasoningText}`,
    );
  });

  it('rejects a relative working directory without creating it', async () => {
    const backend = await createVirtualSandbox({ fs: new InMemoryFs() });
    const { stdout } = await backend.run({ command: 'pwd' });

    await assert.rejects(
      createBashTool({ sandbox: backend, workingDirectory: 'work' }),
      (error: unknown) =>
        InvalidArgumentError.isInstance(error) &&
        error.parameter === 'workingDirectory',
    );
    assert.strictEqual(
      await backend.stat({ path: `${stdout.trim()}/work` }),
      null,
    );
  });

  it('returns a BashException from the sandbox as the tool result and rethrows other errors', async () => {
    class Refused extends BashException {
      format(): CommandResult {
        return { stdout: '', stderr: `${this.message}\n`, exitCode: 9 };
      }
    }
    const backend = await createVirtualSandbox({ fs: new InMemoryFs() });
    const run = backend.run.bind(backend);
    let failure: Error | undefined;
    Object.assign(backend, {
      run: (options: Parameters<typeof run>[0]) => {
        if (failure) throw failure;
        return run(options);
      },
    });
    const { bash } = await createBashTool({ sandbox: backend });

    failure = new Refused('not allowed');
    const refused = await executeBash(
      bash,
      { command: 'true', reasoning: 'hit the refusal' },
      'refused',
    );
    failure = new Error('boom');
    const crashed = executeBash(
      bash,
      { command: 'true', reasoning: 'hit the crash' },
      'crashed',
    );

    assert.deepStrictEqual(refused, {
      stdout: '',
      stderr: 'not allowed\n',
      exitCode: 9,
    });
    await assert.rejects(crashed, /boom/);
  });

  it('fails the read tool call on a missing file', async () => {
    const { tools } = await createBashTool({
      sandbox: await createVirtualSandbox({ fs: new InMemoryFs() }),
    });

    await assert.rejects(
      executeReadFile(tools.readFile, { path: 'missing.txt' }, 'read-missing'),
      /File not found: missing\.txt/,
    );
  });

  it('uploads every file with at most 20 writes in flight', async () => {
    const backend = await createVirtualSandbox({ fs: new InMemoryFs() });
    let inFlight = 0;
    let peak = 0;
    const writeTextFile = backend.writeTextFile.bind(backend);
    Object.assign(backend, {
      writeTextFile: async (options: Parameters<typeof writeTextFile>[0]) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        try {
          await setImmediate();
          await writeTextFile(options);
          return;
        } finally {
          inFlight -= 1;
        }
      },
    });
    const files = Object.fromEntries(
      Array.from({ length: 45 }, (_, index) => [
        `file-${index}.txt`,
        `content ${index}`,
      ]),
    );

    const { sandbox } = await createBashTool({
      sandbox: backend,
      workingDirectory: '/workspace',
      files,
    });

    const uploaded = await Promise.all(
      Object.keys(files).map(async (name) => [
        name,
        await sandbox.readTextFile({ path: `/workspace/${name}` }),
      ]),
    );
    assert.deepStrictEqual(Object.fromEntries(uploaded), files);
    assert.strictEqual(peak, 20);
  });
});

describe('readFile tool', () => {
  it('does not combine optional inputs with OpenAI strict mode', async () => {
    const { tools } = await createBashTool({
      sandbox: await createVirtualSandbox({ fs: new InMemoryFs() }),
    });
    const schema = await asSchema(tools.readFile.inputSchema).jsonSchema;
    const required = new Set(schema.required ?? []);
    const missing = Object.keys(schema.properties ?? {}).filter(
      (property) => !required.has(property),
    );

    assert.ok(
      tools.readFile.strict !== true || missing.length === 0,
      `OpenAI strict tools must require every property; missing: ${missing.join(', ')}`,
    );
  });

  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64',
  );

  it('hands a PNG to the model as an image file part', async () => {
    const { tools, sandbox } = await createBashTool({
      sandbox: await createVirtualSandbox({ fs: new InMemoryFs() }),
      workingDirectory: '/workspace',
    });
    await sandbox.writeBinaryFile({
      path: '/workspace/pixel.png',
      content: png,
    });
    const model: MockLanguageModelV4 = new MockLanguageModelV4({
      doGenerate: async () =>
        model.doGenerateCalls.length === 1
          ? {
              finishReason: { unified: 'tool-calls' as const, raw: undefined },
              usage,
              content: [
                {
                  type: 'tool-call' as const,
                  toolCallId: 'read-png',
                  toolName: 'readFile',
                  input: JSON.stringify({ path: 'pixel.png' }),
                },
              ],
              warnings: [],
            }
          : {
              finishReason: { unified: 'stop' as const, raw: undefined },
              usage,
              content: [{ type: 'text' as const, text: 'a single pixel' }],
              warnings: [],
            },
    });

    const generated = await generateText({
      model,
      tools,
      prompt: 'what is in pixel.png?',
      stopWhen: isStepCount(2),
    });

    const base64 = png.toString('base64');
    const output = await executeReadFile(
      tools.readFile,
      { path: 'pixel.png' },
      'read-png',
    );
    const expected = {
      type: 'content',
      value: [
        {
          type: 'file',
          data: { type: 'data', data: base64 },
          mediaType: 'image/png',
          filename: 'pixel.png',
        } satisfies FileContent,
      ],
    } satisfies ToolResultOutput;
    assert.deepStrictEqual(output, expected);
    assert.deepStrictEqual(generated.steps[0].toolResults[0].output, output);
    const toModelOutput = tools.readFile.toModelOutput;
    assert.ok(toModelOutput);
    assert.deepStrictEqual(
      await toModelOutput({
        toolCallId: 'read-png',
        input: { path: 'pixel.png' },
        output,
      }),
      expected,
    );
    const forwarded = toolResultOutputs(model.doGenerateCalls[1].prompt).at(0);
    assert.strictEqual(forwarded?.type, 'content');
    const filePart = forwarded.value.at(0);
    assert.strictEqual(filePart?.type, 'file');
    assert.strictEqual(filePart.mediaType, 'image/png');
    assert.strictEqual(filePart.filename, 'pixel.png');
    assert.deepStrictEqual(filePart.data, { type: 'data', data: base64 });
  });

  it('returns text using the AI SDK model-output contract', async () => {
    const { tools } = await createBashTool({
      sandbox: await createVirtualSandbox({ fs: new InMemoryFs() }),
      files: { 'notes.txt': 'plain text' },
    });

    const output = await executeReadFile(
      tools.readFile,
      { path: 'notes.txt' },
      'read-text',
    );

    assert.deepStrictEqual(output, { type: 'text', value: 'plain text' });
    const toModelOutput = tools.readFile.toModelOutput;
    assert.ok(toModelOutput);
    assert.deepStrictEqual(
      await toModelOutput({
        toolCallId: 'read-text',
        input: { path: 'notes.txt' },
        output,
      }),
      output,
    );
  });

  it('slices text by 1-based offset and limit', async () => {
    const { tools } = await createBashTool({
      sandbox: await createVirtualSandbox({ fs: new InMemoryFs() }),
      files: { 'notes.txt': 'first\r\nsecond\nthird\rfourth' },
    });

    assert.deepStrictEqual(
      await executeReadFile(
        tools.readFile,
        { path: 'notes.txt', offset: 2, limit: 2 },
        'read-text-range',
      ),
      { type: 'text', value: 'second\nthird' },
    );
  });

  it('hands a PDF to the model as a document file part', async () => {
    const pdf = Buffer.from(
      '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n',
    );
    const { tools, sandbox } = await createBashTool({
      sandbox: await createVirtualSandbox({ fs: new InMemoryFs() }),
      workingDirectory: '/workspace',
    });
    await sandbox.writeBinaryFile({
      path: '/workspace/report.pdf',
      content: pdf,
    });

    const output = await executeReadFile(
      tools.readFile,
      { path: 'report.pdf' },
      'read-pdf',
    );

    const expected = {
      type: 'content',
      value: [
        {
          type: 'file',
          data: { type: 'data', data: pdf.toString('base64') },
          mediaType: 'application/pdf',
          filename: 'report.pdf',
        } satisfies FileContent,
      ],
    } satisfies ToolResultOutput;
    assert.deepStrictEqual(output, expected);
    const toModelOutput = tools.readFile.toModelOutput;
    assert.ok(toModelOutput);
    assert.deepStrictEqual(
      await toModelOutput({
        toolCallId: 'read-pdf',
        input: { path: 'report.pdf' },
        output,
      }),
      expected,
    );
  });

  it('hands every supported image format to the model as a file part', async () => {
    const files = [
      {
        path: 'image.gif',
        content: Buffer.from('GIF89a'),
        mediaType: 'image/gif',
      },
      {
        path: 'image.jpg',
        content: Buffer.from([0xff, 0xd8, 0xff]),
        mediaType: 'image/jpeg',
      },
      {
        path: 'image.webp',
        content: Buffer.concat([
          Buffer.from('RIFF'),
          Buffer.alloc(4),
          Buffer.from('WEBP'),
        ]),
        mediaType: 'image/webp',
      },
    ];
    const { tools, sandbox } = await createBashTool({
      sandbox: await createVirtualSandbox({ fs: new InMemoryFs() }),
      workingDirectory: '/workspace',
    });
    await Promise.all(
      files.map(({ path, content }) =>
        sandbox.writeBinaryFile({ path: `/workspace/${path}`, content }),
      ),
    );

    const outputs = await Promise.all(
      files.map(({ path }) =>
        executeReadFile(tools.readFile, { path }, `read-${path}`),
      ),
    );
    assert.deepStrictEqual(
      outputs,
      files.map(({ path, content, mediaType }) => ({
        type: 'content',
        value: [
          {
            type: 'file',
            data: { type: 'data', data: content.toString('base64') },
            mediaType,
            filename: path,
          },
        ],
      })),
    );
  });

  it('hands XLSX, DOCX, and PPTX files to the model as attachments', async () => {
    const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
    const mediaTypes = {
      'document.docx':
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'slides.pptx':
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'workbook.xlsx':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    } as const;
    const { tools, sandbox } = await createBashTool({
      sandbox: await createVirtualSandbox({ fs: new InMemoryFs() }),
      workingDirectory: '/workspace',
    });
    await Promise.all(
      Object.keys(mediaTypes).map((path) =>
        sandbox.writeBinaryFile({
          path: `/workspace/${path}`,
          content: bytes,
        }),
      ),
    );

    const toModelOutput = tools.readFile.toModelOutput;
    assert.ok(toModelOutput);
    const results = await Promise.all(
      Object.keys(mediaTypes).map(async (path) => {
        const toolCallId = `read-${path}`;
        const input = { path };
        const output = await executeReadFile(tools.readFile, input, toolCallId);
        return {
          output,
          modelOutput: await toModelOutput({ toolCallId, input, output }),
        };
      }),
    );

    assert.deepStrictEqual(
      results,
      Object.entries(mediaTypes).map(([path, mediaType]) => {
        const expected = {
          type: 'content',
          value: [
            {
              type: 'file',
              data: { type: 'data', data: bytes.toString('base64') },
              mediaType,
              filename: path,
            } satisfies FileContent,
          ],
        } satisfies ToolResultOutput;
        return { output: expected, modelOutput: expected };
      }),
    );
  });

  it('returns oversized attachments as model-facing errors', async () => {
    const oversizedPng = Buffer.alloc(5 * 1024 * 1024 + 1);
    png.copy(oversizedPng);
    const { tools, sandbox } = await createBashTool({
      sandbox: await createVirtualSandbox({ fs: new InMemoryFs() }),
      workingDirectory: '/workspace',
    });
    await sandbox.writeBinaryFile({
      path: '/workspace/oversized.png',
      content: oversizedPng,
    });

    const output = await executeReadFile(
      tools.readFile,
      { path: 'oversized.png' },
      'read-oversized-image',
    );
    assert.strictEqual(output.type, 'error-text');
    assert.match(output.value, /^Image exceeds 5\.00 MB limit/);
    const toModelOutput = tools.readFile.toModelOutput;
    assert.ok(toModelOutput);
    assert.deepStrictEqual(
      await toModelOutput({
        toolCallId: 'read-oversized-image',
        input: { path: 'oversized.png' },
        output,
      }),
      output,
    );
  });

  it('refuses HEIC and video bytes with conversion guidance instead of decoding them as text', async () => {
    const { tools, sandbox } = await createBashTool({
      sandbox: await createVirtualSandbox({ fs: new InMemoryFs() }),
      workingDirectory: '/workspace',
    });
    const heic = Uint8Array.fromHex('0000002066747970686569630000000068656963');
    const mov = Uint8Array.fromHex('0000001466747970717420200000000071742020');
    const blob = Uint8Array.fromHex('000000000000000000000000');
    await Promise.all([
      sandbox.writeBinaryFile({
        path: '/workspace/IMG_0001.HEIC',
        content: heic,
      }),
      sandbox.writeBinaryFile({
        path: '/workspace/IMG_0002.MOV',
        content: mov,
      }),
      sandbox.writeBinaryFile({
        path: '/workspace/weights.bin',
        content: blob,
      }),
      sandbox.writeTextFile({ path: '/workspace/notes.txt', content: 'hello' }),
    ]);

    const [still, clip, unknown, text] = await Promise.all([
      executeReadFile(tools.readFile, { path: 'IMG_0001.HEIC' }, 'read-heic'),
      executeReadFile(tools.readFile, { path: 'IMG_0002.MOV' }, 'read-mov'),
      executeReadFile(tools.readFile, { path: 'weights.bin' }, 'read-bin'),
      executeReadFile(tools.readFile, { path: 'notes.txt' }, 'read-text'),
    ]);

    const errorText = (output: ToolResultOutput) =>
      output.type === 'error-text' ? output.value : '';
    assert.deepStrictEqual(
      { still: still.type, clip: clip.type, unknown: unknown.type, text },
      {
        still: 'error-text',
        clip: 'error-text',
        unknown: 'error-text',
        text: { type: 'text', value: 'hello' },
      },
    );
    assert.match(
      errorText(still),
      /^IMG_0001\.HEIC is a binary image\/heic .*heif-dec/,
    );
    assert.match(
      errorText(clip),
      /^IMG_0002\.MOV is a binary video\/mp4 .*ffmpeg -i/,
    );
    assert.match(errorText(unknown), /^weights\.bin is a binary file /);
  });

  it('stops an aborted read before touching the sandbox', async () => {
    const { tools } = await createBashTool({
      sandbox: await createVirtualSandbox({ fs: new InMemoryFs() }),
    });
    const execute = tools.readFile.execute;
    assert.ok(execute);

    // A read that reached the sandbox would fail on the missing file; the
    // abort reason proves the read never started.
    await assert.rejects(
      async () =>
        execute(
          { path: 'missing.txt' },
          {
            ...executionOptions('read-aborted-file'),
            abortSignal: AbortSignal.abort(new Error('read cancelled')),
          },
        ),
      /read cancelled/,
    );
  });
});
