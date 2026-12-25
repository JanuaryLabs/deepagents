import type {
  Experimental_SandboxDirectoryEntry,
  Experimental_SandboxProcess,
  Experimental_SandboxSpawnOptions,
  Experimental_SandboxSpawnOptionsWithStdin,
  Experimental_SandboxSpawnOptionsWithoutStdin,
  Experimental_WritableSandboxProcess,
} from '@ai-sdk/provider-utils';
import { TemporaryFiles } from '@zukhruf/fs';
import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { type Readable, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';

import {
  chatSandboxHandle,
  chatSandboxName,
  collect,
  controlProcess,
  createByteReadable,
  guardFiles,
  guardSession,
  resolveIn,
  streamCalls,
  textCalls,
} from '../session.ts';
import {
  type ChatSandbox,
  type DisposableSandbox,
  type SandboxContext,
  type SandboxFiles,
  type SandboxFilesEnvironment,
  SandboxNotFoundError,
  type SandboxReadinessOptions,
  type SandboxSession,
} from '../types.ts';
import { errorCode, isMissing, realTarget, within } from './host-paths.ts';
import {
  HostSandboxError,
  HostSandboxNotAvailableError,
} from './host-sandbox-errors.ts';

/** The exit code of a command that `commandTimeout` stopped, as `timeout(1)` reports it. */
const COMMAND_TIMEOUT_EXIT_CODE = 124;

/** A command the core asks a {@link HostConfinement} to start. */
export interface HostCommand {
  /** The shell command line; how a shell runs it is the sandboxer's choice. */
  command: string;
  /** The absolute directory it starts in. */
  cwd: string;
  /**
   * The sandbox's own variables, `HOME` (the folder) and `TMPDIR` (the
   * temporary folder). A sandboxer's environment policy may override them.
   */
  baseEnv: { HOME: string; TMPDIR: string };
  /** The caller's variables, over the base and over any sandboxer policy. */
  env: Record<string, string>;
  /** Stops the command after this many milliseconds, which then reports `timedOut`. */
  timeoutMs?: number;
  /** Whether the caller writes to the command's stdin. */
  stdin: boolean;
}

/** A started command, as a sandboxer hands it to the core. */
export interface HostProcess {
  readonly pid?: number;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  wait(): Promise<{ exitCode: number; timedOut: boolean }>;
  /** Ends the whole process tree. The core never calls it after `release()`. */
  kill(): void;
  /** Called once, after `wait()` settled and both outputs finished. */
  release(): void;
}

/** What a sandboxer confines a sandbox's commands to, and its file calls with them. */
export interface HostConfinement {
  /** Its real limits in words, for the model: the Bash tool puts it in its description. */
  readonly description: string;
  spawn(command: HostCommand): Promise<HostProcess>;
  /**
   * Whether a command may read `realPath`. The core follows every link
   * first, so a file call keeps to the paths its commands may reach.
   */
  canRead(realPath: string): boolean;
  /** As {@link HostConfinement.canRead}, for a write. */
  canWrite(realPath: string): boolean;
  /**
   * Releases what the sandboxer holds for this sandbox. The core calls it
   * once, when the sandbox is disposed or closed or its open fails, and
   * starts no command of it afterwards.
   */
  release(): Promise<void>;
}

/**
 * A way to confine a process on this host, such as `mxc()`. The core owns
 * the folders, the session and the file calls; the sandboxer only starts
 * confined commands and says which paths they reach.
 */
export interface HostSandboxer {
  /** Names it in errors and in the one-off's temporary folder, such as `mxc`. */
  readonly name: string;
  /**
   * What it needs to run, in words, for the error a host that cannot run it
   * gets: only the sandboxer knows its own package, runtime and system needs.
   */
  readonly requirements: string;
  /**
   * The confinement of the sandbox over `folder`, where commands start and
   * may write, and `temporary`, their `TMPDIR`: both exist and are real
   * paths, inside `root`, the real directory that also holds the other
   * chats' folders (a one-off's own temporary directory), of which a command
   * must reach nothing else. `context` is the chat of an environment's
   * sandbox; a one-off has none.
   */
  prepare(chat: {
    folder: string;
    temporary: string;
    root: string;
    context?: SandboxContext;
  }): Promise<HostConfinement>;
}

export interface HostSandboxOptions extends SandboxReadinessOptions {
  sandbox: HostSandboxer;
  /** Per-command timeout in milliseconds for `run` and `spawn`; a stopped command exits 124. */
  commandTimeout?: number;
}

export interface HostSandboxEnvironmentOptions extends HostSandboxOptions {
  /**
   * With a chat's id, names that chat's folder. Two environments with the
   * same namespace and root reach the same folders; give each app or
   * deployment its own.
   */
  namespace: string;
  /**
   * The directory that holds each chat's folder, `<root>/<chat sandbox
   * name>`, created when missing. The folder is the chat's sandbox: its
   * files are its state, and the processes a command starts end with it.
   * Workers on several hosts need one filesystem shared by all of them here.
   */
  root: string;
}

/**
 * Creates a sandbox whose commands run on this host, each in a new process
 * that `sandbox` confines to a new temporary folder. A one-off: `dispose`
 * deletes the folder. A folder that outlives the process, so that a chat's
 * next turn finds its files, is a chat's, through
 * {@link HostSandboxEnvironment}.
 *
 * @example
 * ```typescript
 * await using sandbox = await createHostSandbox({ sandbox: mxc() });
 * const result = await sandbox.run({ command: 'echo hello' });
 * ```
 */
export async function createHostSandbox(
  options: HostSandboxOptions,
): Promise<DisposableSandbox> {
  await using onFailure = new AsyncDisposableStack();
  const base = onFailure.use(
    await new TemporaryFiles().directory(`deepagents-${options.sandbox.name}-`),
  );
  const folders = await realFolders(
    join(base.path, 'workspace'),
    join(base.path, 'tmp'),
  );
  const confinement = await options.sandbox.prepare({
    ...folders,
    root: await realpath(base.path),
  });
  onFailure.defer(() => confinement.release());
  const guarded = guardSession(
    hostSession(folders, confinement, options.commandTimeout),
    {
      release: async () => {
        await confinement.release();
        await base.cleanup();
      },
      releasedMessage: `The ${options.sandbox.name} sandbox is disposed.`,
    },
  );
  const sandbox: DisposableSandbox = Object.assign(guarded.session, {
    dispose: guarded.release,
    [Symbol.asyncDispose]: guarded.release,
  });
  await assertRuns(options.sandbox, sandbox);
  await options.readiness?.(sandbox);
  onFailure.move();
  return sandbox;
}

/**
 * Chat sandboxes on this host over folders under `root`. A chat's folder is
 * named from the namespace and the chat's id; it is the chat's sandbox, and
 * its files are all of its state. Nothing runs between commands, so there is
 * no `stop`: each command is a new confined process, and any handle on any
 * host that reaches `root` serves the chat. `delete` removes the folder; a
 * handle opened before it then rejects every operation with
 * {@link SandboxNotFoundError}, also after the chat is opened again.
 */
export class HostSandboxEnvironment implements SandboxFilesEnvironment {
  readonly #options: HostSandboxEnvironmentOptions;

  constructor(options: HostSandboxEnvironmentOptions) {
    this.#options = options;
  }

  async open(chat: SandboxContext): Promise<ChatSandbox> {
    const paths = await this.#paths(chat);
    const folders = await realFolders(paths.folder, paths.temporary);
    return this.#handle(chat, paths.root, folders, () =>
      claimIdentity(paths.identity),
    );
  }

  /** The chat's folder as `open` left it; never makes a folder or an id. */
  async resume(chat: SandboxContext): Promise<ChatSandbox> {
    const name = chatSandboxName(this.#options.namespace, chat);
    let root: string;
    let folders: HostFolders;
    let id: string | undefined;
    try {
      root = await realpath(this.#options.root);
      const paths = chatPaths(root, name);
      id = await currentIdentity(paths.identity);
      folders = {
        folder: await realpath(paths.folder),
        temporary: await realpath(paths.temporary),
      };
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      throw new SandboxNotFoundError(name, { cause: error });
    }
    if (id === undefined) throw new SandboxNotFoundError(name);
    const current = id;
    return this.#handle(chat, root, folders, async () => current);
  }

  async delete(chat: SandboxContext): Promise<void> {
    const paths = await this.#paths(chat);
    await rm(paths.identity, { force: true });
    await rm(paths.folder, { recursive: true, force: true });
    await rm(paths.temporary, { recursive: true, force: true });
  }

  /** The chat's folder with its id, made when it has none, as `open` makes it. */
  async create(chat: SandboxContext): Promise<void> {
    const paths = await this.#paths(chat);
    await realFolders(paths.folder, paths.temporary);
    await claimIdentity(paths.identity);
  }

  /**
   * The chat's folder as `open` left it; never makes a folder or an id.
   * Prepares no sandboxer and runs no command: the calls run in this process
   * and reach the chat's folder and its temporary folder only.
   */
  async files(chat: SandboxContext): Promise<SandboxFiles> {
    const name = chatSandboxName(this.#options.namespace, chat);
    // A copy of `resume`'s lookup of the chat's existing folders and id (strike 2).
    let paths: ReturnType<typeof chatPaths>;
    let folders: HostFolders;
    let found: string | undefined;
    try {
      paths = chatPaths(await realpath(this.#options.root), name);
      found = await currentIdentity(paths.identity);
      folders = {
        folder: await realpath(paths.folder),
        temporary: await realpath(paths.temporary),
      };
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      throw new SandboxNotFoundError(name, { cause: error });
    }
    if (found === undefined) throw new SandboxNotFoundError(name);
    const id = found;
    const reaches = (path: string) =>
      within(path, folders.folder) || within(path, folders.temporary);
    return guardFiles(
      hostFiles(folders.folder, { canRead: reaches, canWrite: reaches }),
      {
        release: async () => {},
        releasedMessage: `The files handle of chat "${chat.chatId}" is closed.`,
        assertCurrent: () => assertIdentity(paths.identity, id, name),
      },
    );
  }

  /**
   * The handle of the chat's `folders`, confined by the sandboxer, whose
   * identity is the id `identify` gives once the confinement is prepared.
   * It proves a command runs and then runs readiness; a failure closes it.
   */
  async #handle(
    chat: SandboxContext,
    root: string,
    folders: HostFolders,
    identify: () => Promise<string>,
  ): Promise<ChatSandbox> {
    const { namespace, sandbox: sandboxer, commandTimeout } = this.#options;
    await using prepared = new AsyncDisposableStack();
    const confinement = await sandboxer.prepare({
      ...folders,
      root,
      context: chat,
    });
    prepared.defer(() => confinement.release());
    const id = await identify();
    const name = chatSandboxName(namespace, chat);
    const identity = chatPaths(root, name).identity;
    const assertCurrent = () => assertIdentity(identity, id, name);
    const owned = prepared.move();
    const sandbox = chatSandboxHandle(
      chat.chatId,
      hostSession(folders, confinement, commandTimeout),
      {
        resume: assertCurrent,
        release: () => owned.disposeAsync(),
        assertCurrent,
        defaultWorkingDirectory: folders.folder,
      },
    );
    await using onFailure = new AsyncDisposableStack();
    onFailure.defer(() => sandbox.close());
    await assertRuns(sandboxer, sandbox);
    await this.#options.readiness?.(sandbox);
    onFailure.move();
    return sandbox;
  }

  async #paths(chat: SandboxContext) {
    await mkdir(this.#options.root, { recursive: true });
    const root = await realpath(this.#options.root);
    return {
      root,
      ...chatPaths(root, chatSandboxName(this.#options.namespace, chat)),
    };
  }
}

/** Where the chat sandbox `name` keeps its folder, temporary folder and id under `root`. */
function chatPaths(root: string, name: string) {
  return {
    folder: join(root, name),
    temporary: join(root, `${name}.tmp`),
    identity: join(root, `${name}.id`),
  };
}

interface HostFolders {
  readonly folder: string;
  readonly temporary: string;
}

async function realFolders(
  folder: string,
  temporary: string,
): Promise<HostFolders> {
  await mkdir(folder, { recursive: true });
  await mkdir(temporary, { recursive: true });
  const [realFolder, realTemporary] = await Promise.all([
    realpath(folder),
    realpath(temporary),
  ]);
  return { folder: realFolder, temporary: realTemporary };
}

/**
 * A sandboxer's own platform check can report a host that refuses every
 * command as supported, as MXC's does, so only a command that runs proves
 * the host.
 */
async function assertRuns(
  sandboxer: HostSandboxer,
  sandbox: SandboxSession,
): Promise<void> {
  let result;
  try {
    result = await sandbox.run({ command: 'true' });
  } catch (error) {
    throw new HostSandboxNotAvailableError(
      sandboxer,
      Error.isError(error) ? error.message : String(error),
      { cause: error },
    );
  }
  if (result.exitCode !== 0) {
    throw new HostSandboxNotAvailableError(
      sandboxer,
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

/** Rejects with `SandboxNotFoundError` once the folder of id `id` is deleted, also when it was made again. */
async function assertIdentity(
  path: string,
  id: string,
  name: string,
): Promise<void> {
  if ((await currentIdentity(path)) !== id) {
    throw new SandboxNotFoundError(name);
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

function hostSession(
  { folder, temporary }: HostFolders,
  confinement: HostConfinement,
  commandTimeout: number | undefined,
): SandboxSession {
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
    const child = await confinement.spawn({
      command: options.command,
      cwd:
        options.workingDirectory === undefined
          ? folder
          : resolveIn(folder, options.workingDirectory),
      baseEnv: { HOME: folder, TMPDIR: temporary },
      env: { ...options.env },
      timeoutMs: commandTimeout,
      stdin: options.stdin === true,
    });
    const outputs = [child.stdout, child.stderr];
    const [stdout, stderr] = outputs.map(drained);
    if (!options.stdin) child.stdin?.end();
    // Releasing a process can close an output that has not ended yet, which
    // drops its rest and leaves its reader waiting: wait() can resolve before
    // stderr ends.
    const outputsEnded = Promise.all(
      outputs
        .filter((output) => output !== null)
        .map((output) =>
          finished(output).catch((error: unknown) => {
            // A kill ends an output without its end: that output is done too.
            if (errorCode(error) !== 'ERR_STREAM_PREMATURE_CLOSE') throw error;
          }),
        ),
    );
    let settled = false;
    const exited = child.wait();
    const exitCode = (async () => {
      try {
        const { exitCode, timedOut } = await exited;
        return timedOut ? COMMAND_TIMEOUT_EXIT_CODE : exitCode;
      } finally {
        await outputsEnded;
        settled = true;
        child.release();
      }
    })();
    const control = controlProcess({
      exitCode,
      kill: async () => {
        if (!settled) child.kill();
      },
      abortSignal: options.abortSignal,
    });
    const process = {
      ...(child.pid === undefined ? {} : { pid: child.pid }),
      stdout,
      stderr,
      ...control,
    };
    if (!options.stdin) return process;
    if (child.stdin === null) {
      throw new HostSandboxError('This sandbox gives a command no stdin.');
    }
    return { ...process, stdin: Writable.toWeb(child.stdin) };
  }

  const { confined, readBinaryFile, writeBinaryFile, stat } = hostFiles(
    folder,
    confinement,
  );

  return {
    description: confinement.description,
    spawn,
    run: async ({ maxOutputLength, ...options }) =>
      collect(await spawn(options), maxOutputLength),
    readBinaryFile,
    writeBinaryFile,
    ...streamCalls({ readBinaryFile, writeBinaryFile }),
    ...textCalls({ readBinaryFile, writeBinaryFile }),
    stat,
    listDirectory: async ({ path, abortSignal }) => {
      abortSignal?.throwIfAborted();
      const target = await confined(path, 'read');
      try {
        const entries = await readdir(target, { withFileTypes: true });
        return entries.map((entry): Experimental_SandboxDirectoryEntry => ({
          name: entry.name,
          type: entry.isSymbolicLink() ? 'symlink' : entryType(entry),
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
          throw new HostSandboxError(`${path} is a directory.`);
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

/**
 * The file calls of the chat folder `folder`, run in this process, which
 * reach only the paths `reach` allows a command.
 */
function hostFiles(
  folder: string,
  reach: Pick<HostConfinement, 'canRead' | 'canWrite'>,
) {
  const confined = async (
    path: string,
    access: 'read' | 'write',
    followLink = true,
  ): Promise<string> => {
    const absolute = resolveIn(folder, path);
    // The file calls run in this process, outside the confinement, so they
    // follow a link as the kernel would and keep to the paths a command
    // reaches: no link leads a call out.
    const target = followLink
      ? await realTarget(absolute)
      : join(await realTarget(dirname(absolute)), basename(absolute));
    const allowed =
      access === 'write' ? reach.canWrite(target) : reach.canRead(target);
    if (!allowed) {
      throw new HostSandboxError(
        `${absolute} is outside the paths the sandbox may ${access}.`,
      );
    }
    return target;
  };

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

  const statFile: SandboxSession['stat'] = async ({ path, abortSignal }) => {
    abortSignal?.throwIfAborted();
    try {
      const found = await stat(await confined(path, 'read'));
      return { type: entryType(found), size: found.size };
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  };

  return { confined, readBinaryFile, writeBinaryFile, stat: statFile };
}

function entryType(
  entry: Pick<Stats, 'isFile' | 'isDirectory'>,
): 'file' | 'directory' | 'other' {
  if (entry.isFile()) return 'file';
  if (entry.isDirectory()) return 'directory';
  return 'other';
}

/**
 * The web stream of a process output. A reader that cancels it drops the
 * rest, and the output keeps draining, so the process runs on instead of
 * dying of SIGPIPE, as the AI SDK's sandbox adapters behave. A second copy
 * is `drained` in apple-container-sandbox.ts: mirror a fix in both.
 */
function drained(pipe: Readable | null): ReadableStream<Uint8Array> {
  const readable = createByteReadable();
  if (pipe === null) {
    readable.close();
    return readable.stream;
  }
  pipe.on('data', (chunk: Buffer) => readable.enqueue(chunk));
  pipe.once('end', () => readable.close());
  pipe.once('error', (error) => readable.error(error));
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
