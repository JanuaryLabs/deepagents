import { createBashTool as createAiSdkBashTool } from '@ai-sdk/tool-bash';
import { tool } from 'ai';
import fg from 'fast-glob';
import { BashTransformPipeline, TeePlugin } from 'just-bash';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { quote } from 'shlex';
import z from 'zod';

import { BashException } from './bash-exception.ts';
import { createReadFileTool } from './read-file-tool/index.ts';
import { withHostOnlyToolMetadata } from './tool-output.ts';
import {
  type BashToolResult,
  type BashToolkit,
  type CommandResult,
  type CreateBashToolOptions,
  type SandboxSession,
  type WrappedBashTool,
  type WriteFileTool,
} from './types.ts';

const DEFAULT_MAX_FILES = 1_000;
const DEFAULT_MAX_OUTPUT_LENGTH = 30_000;
const TEE_OUTPUT_DIR = '/tmp/bash-tool';
const MAX_CONCURRENT_WRITES = 20;
const COMMAND_TIMEOUT_EXIT_CODE = 124;

const REASONING_INSTRUCTION =
  'Every bash tool call must include a brief non-empty "reasoning" input explaining why the command is needed.';

/**
 * `totalLength` is the length a bounded backend reports for the prefix it kept;
 * a backend that does not bound its output reports none, as @ai-sdk/tool-bash's
 * own `limitOutput` assumes.
 */
function truncateOutput(
  output: string,
  maxLength: number,
  totalLength = output.length,
): string {
  if (totalLength <= maxLength) return output;
  return `${output.slice(0, maxLength)}\n[Output truncated: ${totalLength - maxLength} characters omitted.]`;
}

function makeTeeScriptPortable(script: string): string {
  const withoutStatusAssignments = script.replace(
    /\s*;\s*__tps\d+=\$\{PIPESTATUS\[\d+\]\}(?:\s+__tps\d+=\$\{PIPESTATUS\[\d+\]\})*\s*;\s*(!\s+)?\(exit\s+\$__tps\d+\)(?:\s*\|\s*\(exit\s+\$__tps\d+\))*/g,
    (_match, negated: string | undefined) =>
      negated !== undefined && negated !== '' ? '; test $? -ne 0' : '',
  );
  return `set -o pipefail; ${withoutStatusAssignments}`;
}

/**
 * A `timeout` of the AI SDK reaches the tool as a `TimeoutError` abort reason. The
 * tool timeout and the total timeout give the same reason, but after a total
 * timeout the turn has ended, so the result reaches nobody.
 */
function isTimeoutAbort(
  error: unknown,
  signal: AbortSignal | undefined,
): boolean {
  return (
    error === signal?.reason &&
    error instanceof DOMException &&
    error.name === 'TimeoutError'
  );
}

type InitialFile =
  { path: string; content: string } | { path: string; sourcePath: string };

async function listInitialFiles(
  options: CreateBashToolOptions,
): Promise<InitialFile[]> {
  const files = new Map<string, InitialFile>();

  if (options.uploadDirectory) {
    const { source, include = '**/*' } = options.uploadDirectory;
    const absoluteSource = path.resolve(source);
    const uploaded = await fg(include, {
      cwd: absoluteSource,
      dot: true,
      onlyFiles: true,
      ignore: ['**/.git/**', '**/node_modules/**'],
    });
    for (const relativePath of uploaded) {
      files.set(relativePath, {
        path: relativePath,
        sourcePath: path.join(absoluteSource, relativePath),
      });
    }
  }

  for (const [relativePath, content] of Object.entries(options.files ?? {})) {
    files.set(relativePath, { path: relativePath, content });
  }

  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  if (maxFiles > 0 && files.size > maxFiles) {
    throw new Error(
      `Too many files to upload: ${files.size} files exceeds the limit of ${maxFiles}. ` +
        'Increase maxFiles, narrow uploadDirectory.include, or upload files before creating the toolkit.',
    );
  }

  return [...files.values()];
}

async function uploadInitialFiles(
  sandbox: SandboxSession,
  workingDirectory: string | undefined,
  files: InitialFile[],
): Promise<void> {
  for (let index = 0; index < files.length; index += MAX_CONCURRENT_WRITES) {
    await Promise.all(
      files.slice(index, index + MAX_CONCURRENT_WRITES).map(async (file) => {
        const target =
          workingDirectory === undefined
            ? file.path
            : path.posix.join(workingDirectory, file.path);
        await ('content' in file
          ? sandbox.writeTextFile({ path: target, content: file.content })
          : sandbox.writeBinaryFile({
              path: target,
              content: await readFile(file.sourcePath),
            }));
      }),
    );
  }
}

/**
 * Build the DeepAgents-owned bash/readFile/writeFile toolkit around a sandbox.
 * The sandbox provides isolation and execution; these tools only translate AI
 * SDK tool calls into that backend contract.
 */
export async function createBashTool<SANDBOX extends SandboxSession>(
  options: CreateBashToolOptions<SANDBOX>,
): Promise<BashToolkit<SANDBOX>> {
  const { workingDirectory, sandbox } = options;
  const maxOutputLength = options.maxOutputLength ?? DEFAULT_MAX_OUTPUT_LENGTH;
  const initialFiles = await listInitialFiles(options);

  const aiSdkBash = createAiSdkBashTool({ workingDirectory, maxOutputLength });
  if (workingDirectory !== undefined) {
    const created = await sandbox.run({
      command: `mkdir -p -- ${quote(workingDirectory)}`,
      maxOutputLength,
    });
    if (created.exitCode !== 0) {
      throw new Error(`Failed to create working directory: ${created.stderr}`);
    }
  }
  const aiSdkDescription =
    typeof aiSdkBash.description === 'function'
      ? aiSdkBash.description({ context: {}, experimental_sandbox: sandbox })
      : aiSdkBash.description;
  await uploadInitialFiles(sandbox, workingDirectory, initialFiles);

  const experimentalTeeTransform = options.experimentalTeeTransform ?? false;

  const bash: WrappedBashTool = tool({
    description: [
      aiSdkDescription,
      experimentalTeeTransform &&
        `Pipeline stdout is captured under ${TEE_OUTPUT_DIR}/. Use the returned teeFiles paths to inspect full intermediate output.`,
      options.extraInstructions,
      REASONING_INSTRUCTION,
    ]
      .filter(Boolean)
      .join('\n\n'),
    inputSchema: z.object({
      command: z.string().describe('The bash command to execute'),
      reasoning: z
        .string()
        .trim()
        .min(1)
        .describe('Brief reason for executing this command'),
    }),
    execute: async (
      { command: originalCommand },
      executionOptions,
    ): Promise<BashToolResult> => {
      let command = originalCommand;
      let teeFiles: CommandResult['teeFiles'];
      const { abortSignal } = executionOptions;
      const startedAt = performance.now();
      let result: CommandResult;
      try {
        const before = options.onBeforeBashCall?.({ command });
        if (before?.command !== undefined) command = before.command;

        let script = command;
        if (experimentalTeeTransform) {
          const pipeline = new BashTransformPipeline().use(
            new TeePlugin({ outputDir: TEE_OUTPUT_DIR }),
          );
          const transformed = pipeline.transform(command);
          script = `mkdir -p ${quote(TEE_OUTPUT_DIR)} && ${makeTeeScriptPortable(transformed.script)}`;
          teeFiles = transformed.metadata.teeFiles.map(
            (file: { command: string; stdoutFile: string }) => ({
              command: file.command,
              stdoutFile: file.stdoutFile,
            }),
          );
        }

        result = await sandbox.run({
          command: script,
          ...(workingDirectory !== undefined ? { workingDirectory } : {}),
          abortSignal,
          maxOutputLength,
        });
      } catch (error) {
        if (error instanceof BashException) {
          result = error.format();
        } else if (isTimeoutAbort(error, abortSignal)) {
          result = {
            stdout: '',
            stderr: `Command timed out after ${Math.round(performance.now() - startedAt)} ms`,
            exitCode: COMMAND_TIMEOUT_EXIT_CODE,
          };
        } else {
          throw error;
        }
      }
      const { stdoutLength, stderrLength, ...output } = result;
      result = {
        ...output,
        stdout: truncateOutput(output.stdout, maxOutputLength, stdoutLength),
        stderr: truncateOutput(output.stderr, maxOutputLength, stderrLength),
        ...(teeFiles ? { teeFiles } : {}),
      };

      const executionMeta = result.meta;
      const after = options.onAfterBashCall?.({ command, result });
      if (after?.result !== undefined) result = after.result;

      const meta = { ...executionMeta, ...result.meta, ...after?.meta };
      return Object.keys(meta).length > 0 ? { ...result, meta } : result;
    },
  });

  const readFileTool = createReadFileTool({ sandbox, workingDirectory });

  const writeFile: WriteFileTool = tool({
    description:
      'Write content to a file in the sandbox. Creates parent directories if needed.',
    inputSchema: z.object({
      path: z.string().describe('The path where the file should be written'),
      content: z.string().describe('The content to write to the file'),
    }),
    execute: async ({ path: filePath, content }) => {
      try {
        await sandbox.writeTextFile({
          path:
            workingDirectory === undefined
              ? filePath
              : path.posix.resolve(workingDirectory, filePath),
          content,
        });
        return { success: true } as const;
      } catch (error) {
        if (error instanceof BashException) return error.format();
        throw error;
      }
    },
  });

  const tools = withHostOnlyToolMetadata({
    bash,
    readFile: readFileTool,
    writeFile,
  });
  return { bash: tools.bash, tools, sandbox };
}
