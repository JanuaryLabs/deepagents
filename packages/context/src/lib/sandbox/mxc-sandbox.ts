import type {
  Experimental_SandboxDirectoryEntry,
  Experimental_SandboxProcess,
  Experimental_SandboxSpawnOptions,
  Experimental_SandboxSpawnOptionsWithStdin,
  Experimental_SandboxSpawnOptionsWithoutStdin,
  Experimental_WritableSandboxProcess,
} from '@ai-sdk/provider-utils';
import type { ContainerRequest } from '@microsoft/mxc-sdk/v1';
import { TemporaryFiles } from '@zukhruf/fs';
import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';

import {
  chatSandboxHandle,
  chatSandboxName,
  collect,
  controlProcess,
  createByteReadable,
  guardSession,
  resolveIn,
  textCalls,
} from './session.ts';
import { shellQuote } from './shell-quote.ts';
import {
  type ChatSandbox,
  type DisposableSandbox,
  type SandboxContext,
  type SandboxEnvironment,
  SandboxNotFoundError,
  type SandboxReadinessOptions,
  type SandboxSession,
} from './types.ts';

type MxcSdk = typeof import('@microsoft/mxc-sdk/v1');

/** The exit code of a command that `commandTimeout` stopped, as `timeout(1)` reports it. */
const COMMAND_TIMEOUT_EXIT_CODE = 124;

/** The links followed while resolving one path before it counts as a loop, as Linux's MAXSYMLINKS. */
const MAX_LINKS = 40;

/**
 * MXC's request for everything the backend does not own: further paths the
 * commands may read, write or never reach, network egress and ingress, the
 * environment, the UI and the containment backend. The network stays denied
 * unless it allows it. The backend sets the command, the working directory,
 * the timeout and the container name, and adds the sandbox's folder to
 * `filesystem.readwritePaths`.
 */
export type MxcPolicy = Omit<
  ContainerRequest,
  'command' | 'workingDirectory' | 'timeoutMs' | 'containerName'
>;

export interface MxcSandboxOptions extends SandboxReadinessOptions {
  /** Per-command timeout in milliseconds for `run` and `spawn`; a stopped command exits 124. */
  commandTimeout?: number;
  policy?: MxcPolicy;
}

export interface MxcSandboxEnvironmentOptions extends SandboxReadinessOptions {
  /**
   * With a chat's id, names that chat's folder. Two environments with the
   * same namespace and root reach the same folders; give each app or
   * deployment its own.
   */
  namespace: string;
  /**
   * The directory that holds each chat's folder, `<root>/<chat sandbox
   * name>`, created when missing. The folder is the chat's sandbox: its
   * files are its state. Workers on several hosts need one filesystem shared
   * by all of them here; a process a command leaves running stays on the
   * host that started it.
   */
  root: string;
  /** Per-command timeout in milliseconds for `run` and `spawn`; a stopped command exits 124. */
  commandTimeout?: number;
  /** A chat's {@link MxcPolicy}, given on every `open` with the chat it opens. */
  policy?: (chat: SandboxContext) => MxcPolicy;
}

export class MxcSandboxError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'MxcSandboxError';
  }
}

/**
 * The package `@microsoft/mxc-sdk` is not installed, Node is older than 24,
 * or this host refused to run a sandboxed command: Linux without bubblewrap
 * or without user namespaces (default Docker security, Ubuntu 24.04's
 * AppArmor restriction), or a platform MXC does not cover.
 */
export class MxcNotAvailableError extends MxcSandboxError {
  constructor(detail: string, options?: ErrorOptions) {
    super(
      `MXC cannot run a sandboxed command on this host: ${detail}. It needs the package @microsoft/mxc-sdk (Node >= 24) and, on Linux, bubblewrap with unprivileged user namespaces.`,
      options,
    );
    this.name = 'MxcNotAvailableError';
  }
}

/** Where a sandbox's commands may write, and what its own file calls may touch. */
interface MxcBoundary {
  readonly folder: string;
  readonly temporary: string;
  readonly writable: readonly string[];
  readonly readable: readonly string[];
  readonly denied: readonly string[];
}

/**
 * Creates a sandbox whose commands MXC runs on this host, each in a new
 * process that the operating system confines (Seatbelt on macOS,
 * bubblewrap on Linux) to a new temporary folder. A one-off: `dispose`
 * deletes the folder. A folder that outlives the process, so that a chat's
 * next turn finds its files, is a chat's, through
 * {@link MxcSandboxEnvironment}.
 *
 * Requires the optional peer dependency `@microsoft/mxc-sdk`.
 *
 * @example
 * ```typescript
 * await using sandbox = await createMxcSandbox();
 * const result = await sandbox.run({ command: 'echo hello' });
 * ```
 */
export async function createMxcSandbox(
  options: MxcSandboxOptions = {},
): Promise<DisposableSandbox> {
  const sdk = await importMxc();
  await using onFailure = new AsyncDisposableStack();
  const base = onFailure.use(
    await new TemporaryFiles().directory('deepagents-mxc-'),
  );
  const boundary = await mxcBoundary(
    join(base.path, 'workspace'),
    join(base.path, 'tmp'),
    options.policy,
  );
  const guarded = guardSession(
    mxcSession(sdk, boundary, options.policy, options.commandTimeout),
    { release: base.cleanup, releasedMessage: 'The MXC sandbox is disposed.' },
  );
  const sandbox: DisposableSandbox = Object.assign(guarded.session, {
    dispose: guarded.release,
    [Symbol.asyncDispose]: guarded.release,
  });
  await assertRuns(sandbox);
  await options.readiness?.(sandbox);
  onFailure.move();
  return sandbox;
}

/**
 * Chat sandboxes of MXC over folders under `root`. A chat's folder is named
 * from the namespace and the chat's id; it is the chat's sandbox, and its
 * files are all of its state. Nothing runs between commands, so there is no
 * `stop`: each command is a new confined process, and any handle on any host
 * that reaches `root` serves the chat. `delete` removes the folder; a handle
 * opened before it then rejects every operation with
 * {@link SandboxNotFoundError}, also after the chat is opened again.
 */
export class MxcSandboxEnvironment implements SandboxEnvironment {
  readonly #options: MxcSandboxEnvironmentOptions;

  constructor(options: MxcSandboxEnvironmentOptions) {
    this.#options = options;
  }

  async open(chat: SandboxContext): Promise<ChatSandbox> {
    const { namespace, commandTimeout, policy, readiness } = this.#options;
    const sdk = await importMxc();
    const paths = await this.#paths(chat);
    const chatPolicy = policy?.(chat);
    const boundary = await mxcBoundary(
      paths.folder,
      paths.temporary,
      chatPolicy,
    );
    const id = await claimIdentity(paths.identity);
    const name = chatSandboxName(namespace, chat);
    const assertCurrent = async () => {
      if ((await currentIdentity(paths.identity)) !== id) {
        throw new SandboxNotFoundError(name);
      }
    };
    const sandbox = chatSandboxHandle(
      chat.chatId,
      mxcSession(sdk, boundary, chatPolicy, commandTimeout),
      {
        resume: assertCurrent,
        release: async () => {},
        assertCurrent,
        defaultWorkingDirectory: boundary.folder,
      },
    );
    await using onFailure = new AsyncDisposableStack();
    onFailure.defer(() => sandbox.close());
    await assertRuns(sandbox);
    await readiness?.(sandbox);
    onFailure.move();
    return sandbox;
  }

  async delete(chat: SandboxContext): Promise<void> {
    const paths = await this.#paths(chat);
    await rm(paths.identity, { force: true });
    await rm(paths.folder, { recursive: true, force: true });
    await rm(paths.temporary, { recursive: true, force: true });
  }

  async #paths(chat: SandboxContext) {
    await mkdir(this.#options.root, { recursive: true });
    const root = await realpath(this.#options.root);
    const name = chatSandboxName(this.#options.namespace, chat);
    return {
      folder: join(root, name),
      temporary: join(root, `${name}.tmp`),
      identity: join(root, `${name}.id`),
    };
  }
}

async function importMxc(): Promise<MxcSdk> {
  try {
    return await import('@microsoft/mxc-sdk/v1');
  } catch (error) {
    throw new MxcNotAvailableError(
      'the package @microsoft/mxc-sdk/v1 does not load',
      {
        cause: error,
      },
    );
  }
}

/**
 * MXC's platform support reports a host that refuses every command as
 * supported, so only a command that runs proves the host.
 */
async function assertRuns(sandbox: SandboxSession): Promise<void> {
  let result;
  try {
    result = await sandbox.run({ command: 'true' });
  } catch (error) {
    throw new MxcNotAvailableError(
      Error.isError(error) ? error.message : String(error),
      { cause: error },
    );
  }
  if (result.exitCode !== 0) {
    throw new MxcNotAvailableError(
      result.stderr.trim() || `a probe command exited ${result.exitCode}`,
    );
  }
}

/** The id a chat's folder was created with; a new id means a new folder. */
async function claimIdentity(path: string): Promise<string> {
  const id = randomUUID();
  try {
    await writeFile(path, id, { flag: 'wx' });
    return id;
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
    const existing = await currentIdentity(path);
    if (existing === undefined) return claimIdentity(path);
    return existing;
  }
}

async function currentIdentity(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

async function mxcBoundary(
  folder: string,
  temporary: string,
  policy: MxcPolicy | undefined,
): Promise<MxcBoundary> {
  await mkdir(folder, { recursive: true });
  await mkdir(temporary, { recursive: true });
  const real = (paths: readonly string[] | undefined) =>
    Promise.all((paths ?? []).map((path) => realTarget(resolve(path))));
  const [realFolder, realTemporary, writable, readonly, denied] =
    await Promise.all([
      realpath(folder),
      realpath(temporary),
      real(policy?.filesystem?.readwritePaths),
      real(policy?.filesystem?.readonlyPaths),
      real(policy?.filesystem?.deniedPaths),
    ]);
  return {
    folder: realFolder,
    temporary: realTemporary,
    writable: [realFolder, realTemporary, ...writable],
    readable: [realFolder, realTemporary, ...writable, ...readonly],
    denied,
  };
}

function mxcSession(
  sdk: MxcSdk,
  boundary: MxcBoundary,
  policy: MxcPolicy | undefined,
  commandTimeout: number | undefined,
): SandboxSession {
  const { folder } = boundary;

  const request = ({
    command,
    workingDirectory,
    env,
  }: Experimental_SandboxSpawnOptions): ContainerRequest => ({
    ...policy,
    command: `bash -c ${shellQuote(command)}`,
    workingDirectory:
      workingDirectory === undefined
        ? folder
        : resolveIn(folder, workingDirectory),
    timeoutMs: commandTimeout,
    filesystem: {
      ...policy?.filesystem,
      readwritePaths: [
        folder,
        boundary.temporary,
        ...(policy?.filesystem?.readwritePaths ?? []),
      ],
    },
    environment: {
      HOME: folder,
      TMPDIR: boundary.temporary,
      ...policy?.environment,
      ...env,
    },
    inheritDefaultEnvironment: policy?.inheritDefaultEnvironment ?? true,
  });

  function spawn(
    options: Experimental_SandboxSpawnOptionsWithStdin,
  ): Promise<Experimental_WritableSandboxProcess>;
  function spawn(
    options: Experimental_SandboxSpawnOptionsWithoutStdin,
  ): Promise<Experimental_SandboxProcess>;
  function spawn(
    options: Experimental_SandboxSpawnOptions,
  ): Promise<Experimental_SandboxProcess | Experimental_WritableSandboxProcess>;
  async function spawn(
    options: Experimental_SandboxSpawnOptions,
  ): Promise<
    Experimental_SandboxProcess | Experimental_WritableSandboxProcess
  > {
    options.abortSignal?.throwIfAborted();
    const child = await sdk.spawn(request(options));
    // MXC drains any stream not taken before wait(), so every stream is taken first.
    const input = child.standardInput;
    const outputs = [child.standardOutput, child.standardError];
    const [stdout, stderr] = outputs.map(readableOf);
    if (!options.stdin) input?.end();
    // dispose() closes an output that has not ended yet, which drops its rest
    // and leaves its reader waiting: wait() can resolve before stderr ends.
    const outputsEnded = Promise.all(
      outputs.map(
        (output) =>
          output &&
          finished(output).catch((error: unknown) => {
            // A kill ends an output without its end: that output is done too.
            if (errorCode(error) !== 'ERR_STREAM_PREMATURE_CLOSE') throw error;
          }),
      ),
    );
    let settled = false;
    const exitCode = child
      .wait()
      .then(({ exitCode, timedOut }) =>
        timedOut ? COMMAND_TIMEOUT_EXIT_CODE : exitCode,
      )
      .finally(async () => {
        await outputsEnded;
        settled = true;
        child.dispose();
      });
    const control = controlProcess({
      exitCode,
      kill: async () => {
        if (!settled) child.kill();
      },
      abortSignal: options.abortSignal,
    });
    const process = {
      ...(child.id > 0 ? { pid: child.id } : {}),
      stdout,
      stderr,
      ...control,
    };
    if (!options.stdin) return process;
    if (input === null) {
      throw new MxcSandboxError('This MXC backend gives a command no stdin.');
    }
    return { ...process, stdin: Writable.toWeb(input) };
  }

  const confined = (
    path: string,
    access: 'read' | 'write',
    followLink = true,
  ) => confine(boundary, resolveIn(folder, path), access, followLink);

  const readBinaryFile: SandboxSession['readBinaryFile'] = async ({
    path,
    abortSignal,
  }) => {
    abortSignal?.throwIfAborted();
    const target = await confined(path, 'read');
    try {
      return new Uint8Array(await readFile(target, { signal: abortSignal }));
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  };

  const writeBinaryFile: SandboxSession['writeBinaryFile'] = async ({
    path,
    content,
    abortSignal,
  }) => {
    abortSignal?.throwIfAborted();
    const target = await confined(path, 'write');
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, { signal: abortSignal });
  };

  return {
    description: `Commands run under Bash on this host, each in a new process that MXC confines to the folder ${folder}, where they start; the network is denied unless the sandbox's policy allows it.`,
    spawn,
    run: async ({ maxOutputLength, ...options }) =>
      collect(await spawn(options), maxOutputLength),
    readBinaryFile,
    writeBinaryFile,
    ...textCalls({ readBinaryFile, writeBinaryFile }),
    readFile: async (options) => {
      const bytes = await readBinaryFile(options);
      return bytes === null
        ? null
        : new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          });
    },
    writeFile: async ({ content, ...options }) =>
      writeBinaryFile({
        ...options,
        content: new Uint8Array(await new Response(content).arrayBuffer()),
      }),
    stat: async ({ path, abortSignal }) => {
      abortSignal?.throwIfAborted();
      try {
        const found = await stat(await confined(path, 'read'));
        return { type: kindOf(found), size: found.size };
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    listDirectory: async ({ path, abortSignal }) => {
      abortSignal?.throwIfAborted();
      const target = await confined(path, 'read');
      try {
        const entries = await readdir(target, { withFileTypes: true });
        return entries.map((entry): Experimental_SandboxDirectoryEntry => ({
          name: entry.name,
          type: entry.isSymbolicLink() ? 'symlink' : kindOf(entry),
        }));
      } catch (error) {
        // readdir says ENOTDIR both for a file, which is an error, and for a path under a file, which is missing.
        if (errorCode(error) === 'ENOENT') return null;
        if (errorCode(error) === 'ENOTDIR' && (await isAbsent(target))) {
          return null;
        }
        throw error;
      }
    },
    deleteFile: async ({ path, abortSignal }) => {
      abortSignal?.throwIfAborted();
      const target = await confined(path, 'write', false);
      try {
        if ((await lstat(target)).isDirectory()) {
          throw new MxcSandboxError(`${path} is a directory.`);
        }
        await unlink(target);
        return true;
      } catch (error) {
        if (isMissing(error)) return false;
        throw error;
      }
    },
  };
}

function kindOf(
  entry: Pick<Stats, 'isFile' | 'isDirectory'>,
): 'file' | 'directory' | 'other' {
  if (entry.isFile()) return 'file';
  if (entry.isDirectory()) return 'directory';
  return 'other';
}

/**
 * The real path a file call on `path` reaches, checked against the
 * boundary: the sandbox's own calls run in this process, outside MXC, so
 * they keep to the paths its commands may reach. A link on the way, the
 * last one too unless `followLink` is false, is followed as the kernel
 * follows it, so no link leads a call out.
 */
async function confine(
  boundary: MxcBoundary,
  path: string,
  access: 'read' | 'write',
  followLink: boolean,
): Promise<string> {
  const target = followLink
    ? await realTarget(path)
    : join(await realTarget(dirname(path)), basename(path));
  const allowed = access === 'write' ? boundary.writable : boundary.readable;
  if (
    boundary.denied.some((root) => within(target, root)) ||
    !allowed.some((root) => within(target, root))
  ) {
    throw new MxcSandboxError(
      `${path} is outside the paths the sandbox may ${access}.`,
    );
  }
  return target;
}

/** `path` with every link followed, its missing tail kept as written. */
async function realTarget(path: string, links = 0): Promise<string> {
  if (links > MAX_LINKS) {
    throw new MxcSandboxError(`Too many symbolic links in ${path}.`);
  }
  try {
    return await realpath(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  try {
    if ((await lstat(path)).isSymbolicLink()) {
      return await realTarget(
        resolve(dirname(path), await readlink(path)),
        links + 1,
      );
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const parent = dirname(path);
  if (parent === path) return path;
  return join(await realTarget(parent, links), basename(path));
}

function within(path: string, root: string): boolean {
  return (
    path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
  );
}

/**
 * The web stream of a process output. A reader that cancels it drops the
 * rest, and the output keeps draining, so the process runs on instead of
 * dying of SIGPIPE, as the AI SDK's sandbox adapters behave.
 */
function readableOf(stream: Readable | null): ReadableStream<Uint8Array> {
  const readable = createByteReadable();
  if (stream === null) {
    readable.close();
    return readable.stream;
  }
  stream.on('data', (chunk: Buffer) => readable.enqueue(chunk));
  stream.once('end', () => readable.close());
  stream.once('error', (error) => readable.error(error));
  return readable.stream;
}

async function isAbsent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (isMissing(error)) return true;
    throw error;
  }
}

function errorCode(error: unknown): string | undefined {
  return Error.isError(error) &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

/** A missing path, or a path under a file, as a read reports it. */
function isMissing(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}
