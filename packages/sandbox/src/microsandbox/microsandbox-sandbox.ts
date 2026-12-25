import {
  type Experimental_SandboxFileStat,
  type Experimental_SandboxProcess,
  type Experimental_SandboxSpawnOptions,
  type Experimental_SandboxSpawnOptionsWithStdin,
  type Experimental_SandboxSpawnOptionsWithoutStdin,
  type Experimental_WritableSandboxProcess,
} from '@ai-sdk/provider-utils';
import type {
  Sandbox as MicrosandboxVm,
  SandboxBuilder,
  SandboxFsOps,
} from 'microsandbox';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';

import type {
  SandboxBindVolume,
  SandboxExternalVolume,
} from '../container-engine.ts';
import { FILE_STAT_TYPES } from '../container-session.ts';
import {
  chatSandboxHandle,
  chatSandboxLabels,
  chatSandboxName,
  collect,
  commandTimeoutIfSet,
  controlProcess,
  createByteReadable,
  guardSession,
  resolveIn,
  textCalls,
} from '../session.ts';
import {
  type ChatSandbox,
  type DisposableSandbox,
  type SandboxContext,
  SandboxNotFoundError,
  type SandboxReadinessOptions,
  type SandboxSession,
  type StoppableSandboxEnvironment,
} from '../types.ts';

export const MICROSANDBOX_DEFAULT_DESTINATION = '/workspace';
const MICROSANDBOX_DEFAULT_IMAGE = 'bash:5.3-alpine3.24';
const COMMAND_TIMEOUT_EXIT_CODE = 124;

/** Killing a command at its timeout failed; the command runs on until it exits. */
class TimeoutKillWarning extends Error {
  readonly code = 'DEEPAGENTS_CONTEXT_MICROSANDBOX_TIMEOUT_KILL_FAILED';
  readonly detail: string;

  constructor(failure: unknown, command: string) {
    super(
      `Killing a command at its timeout failed, and the command runs on until it exits: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.name = 'TimeoutKillWarning';
    this.detail = `command: ${command}`;
  }
}

// The SDK has no typed not-found error. The guest's errno ends the message, as
// in "sandbox fs error: stat: No such file or directory (os error 2)": ENOENT
// is 2, and ENOTDIR (20) is a path under a file.
const NOT_FOUND_MESSAGE = /\(os error (?:2|20)\)$/;
// The host's errno ends an `IoError` message the same way: EACCES is 13.
const PERMISSION_DENIED_MESSAGE = /\(os error 13\)$/;

/**
 * How many milliseconds a VM has to shut down before it is killed. It is below
 * the 10 s after which the SDK (0.7.16) gives up reaching a VM that does not
 * answer, because that failure has no type and leaves the VM running.
 */
const SHUTDOWN_BUDGET = 8_000;

type MicrosandboxSdk = typeof import('microsandbox');
// The SDK types the argument of `patch` and `volume` callbacks as `any`.
type PatchBuilder = InstanceType<MicrosandboxSdk['PatchBuilder']>;
type MountBuilder = InstanceType<MicrosandboxSdk['MountBuilder']>;
type WithVm = <T>(operation: (vm: MicrosandboxVm) => Promise<T>) => Promise<T>;

export interface MicrosandboxSandboxOptions extends SandboxReadinessOptions {
  /**
   * The directory commands start in and relative paths resolve against,
   * created at boot (default `'/workspace'`). Microsandbox images default to
   * `/`, and common images ship no `/workspace`, so the factory creates it.
   */
  workdir?: string;
  /** Per-command timeout in milliseconds for `run` and `spawn`. */
  commandTimeout?: number;
  /**
   * Fluent access to the SDK builder for everything the factory does not
   * own: image (default `'bash:5.3-alpine3.24'`), cpus, memory, env,
   * volumes, network policy, secrets, user, idle timeout, ….
   *
   * The factory applies its own setters after this callback — `workdir`,
   * the required Bash shell, and the ephemeral, attached VM that `dispose`
   * removes — so `configure` cannot change what the lifecycle logic relies
   * on.
   */
  configure?: (builder: SandboxBuilder) => SandboxBuilder;
}

/**
 * Named `MicrosandboxSandboxError` (not `MicrosandboxError`) because the SDK
 * itself exports a `MicrosandboxError` base class and this module is
 * re-exported through the package barrel.
 */
export class MicrosandboxSandboxError extends Error {
  constructor(message: string, cause?: Error) {
    super(message);
    this.name = 'MicrosandboxSandboxError';
    this.cause = cause;
  }
}

export class MicrosandboxNotAvailableError extends MicrosandboxSandboxError {
  constructor(cause?: Error) {
    super(
      'microsandbox is not installed or its runtime is unavailable. Install it with: npm install microsandbox (requires Node >= 22 and hardware virtualization: Apple silicon, Linux with KVM, or Windows with WHP)',
      cause,
    );
    this.name = 'MicrosandboxNotAvailableError';
  }
}

export class MicrosandboxCreationError extends MicrosandboxSandboxError {
  constructor(message: string, cause?: Error) {
    super(`Failed to create microsandbox: ${message}`, cause);
    this.name = 'MicrosandboxCreationError';
  }
}

/**
 * Creates a sandbox backed by a microsandbox microVM.
 *
 * Each sandbox is a hardware-isolated VM with its own Linux kernel, booted
 * in-process through the SDK's native binding — no daemon, no API key.
 * Boots standard OCI images in about a second; per-command latency inside a
 * running sandbox is single-digit milliseconds.
 *
 * The factory never touches the SDK's process-global backend selection
 * (`setDefaultBackend`) — callers targeting the cloud backend configure it
 * themselves before calling this.
 *
 * Requires the optional peer dependency `microsandbox`.
 *
 * A one-off: the VM gets a generated name, which nothing else reaches, and
 * `dispose` stops and removes it; afterwards every operation rejects. One that
 * does not shut down within 8 seconds is killed. A failed start ends the VM in
 * the same way, and rejects with a `SuppressedError` of both errors when that
 * fails too. A VM that outlives the process, so that a chat's next turn finds
 * its files, is a chat's, through {@link MicrosandboxSandboxEnvironment}.
 *
 * @example
 * ```typescript
 * await using sandbox = await createMicrosandboxSandbox();
 * const result = await sandbox.run({ command: 'echo hello' });
 * ```
 */
export async function createMicrosandboxSandbox(
  options: MicrosandboxSandboxOptions = {},
): Promise<DisposableSandbox> {
  const sdk = await importMicrosandbox();
  const name = `deepagents-msb-${randomUUID()}`;
  const workdir = options.workdir ?? MICROSANDBOX_DEFAULT_DESTINATION;

  let vm: MicrosandboxVm;
  try {
    // `workdir()` alone fails boot validation when the image lacks the
    // directory, so patch it into the rootfs first.
    let builder = sdk.Sandbox.builder(name)
      .image(MICROSANDBOX_DEFAULT_IMAGE)
      .patch((patch: PatchBuilder) => patch.mkdir(workdir));
    if (options.configure) builder = options.configure(builder);
    // Set after `configure`, so that `dispose` stops and removes the VM: a
    // detached one would outlive it, and a persisted one its stop.
    vm = await builder
      .workdir(workdir)
      .shell('bash')
      .ephemeral(true)
      .detached(false)
      .create();
  } catch (error) {
    throw normalizeMicrosandboxError(error, sdk);
  }

  const { session, release } = guardSession(
    microsandboxSession({
      sdk,
      withVm: async (operation) => {
        try {
          return await operation(vm);
        } catch (error) {
          // The VM is removed when it stops, so one that no longer runs is gone.
          if (error instanceof sdk.SandboxNotRunningError) {
            throw new SandboxNotFoundError(name, { cause: error });
          }
          throw error;
        }
      },
      workdir,
      commandTimeout: options.commandTimeout,
    }),
    {
      release: () => endOneOff(sdk, vm),
      releasedMessage: `The sandbox "${name}" is disposed.`,
    },
  );
  await using onFailure = new AsyncDisposableStack();
  onFailure.defer(release);
  try {
    await vm.fs().mkdir(workdir);
    await assertMicrosandboxBash(vm);
  } catch (error) {
    throw normalizeMicrosandboxError(error, sdk);
  }
  const sandbox: DisposableSandbox = Object.assign(session, {
    dispose: release,
    [Symbol.asyncDispose]: release,
  });
  await options.readiness?.(sandbox);
  onFailure.move();
  return sandbox;
}

/**
 * A volume of a chat's VM: a host directory, or a microsandbox named volume
 * that exists before the VM (`msb volume create`), which the environment never
 * creates or removes.
 */
export type MicrosandboxChatVolume =
  SandboxBindVolume | Omit<SandboxExternalVolume, 'subPath' | 'noCopy'>;

export interface MicrosandboxSandboxEnvironmentOptions extends SandboxReadinessOptions {
  /**
   * With a chat's id, names that chat's VM. Two environments with the same
   * namespace on one host reach the same VMs; give each app or deployment
   * its own.
   */
  namespace: string;
  /**
   * The OCI image of a chat's VM (default `'bash:5.3-alpine3.24'`). A chat's
   * VM has no installers: a second worker could reach it before they finish,
   * so what it needs belongs in its image.
   */
  image?: string;
  /**
   * The directory commands start in and relative paths resolve against,
   * created at boot (default `'/workspace'`).
   */
  workdir?: string;
  /** Per-command timeout in milliseconds for `run` and `spawn`. */
  commandTimeout?: number;
  /**
   * The volumes of a chat's VM, given when `open` creates it. Its durable
   * files belong here: the rest is lost when the VM is deleted. A bind
   * mount's `hostPath` must have no symbolic link in it, which macOS's
   * `/var` and `/tmp` are.
   */
  volumes?: (chat: SandboxContext) => MicrosandboxChatVolume[];
  /**
   * The SDK builder, for what the environment does not own: cpus, memory,
   * env, network policy, secrets, user, …. Applied only when `open` creates
   * the VM. The environment then sets the image, the name, the labels, the
   * workdir, the volumes, the Bash shell, `ephemeral(false)` and
   * `detached(true)`, so the VM outlives the process that created it.
   */
  configure?: (builder: SandboxBuilder) => SandboxBuilder;
}

/**
 * Chat microVMs of microsandbox on this host. A chat's VM is named from the
 * namespace and the chat's id, and carries the labels
 * `deepagents.sandbox.namespace` and `deepagents.sandbox.chat`. It is
 * detached and persisted: it outlives the process that opened it, `stop`
 * keeps its root filesystem, and the next `open` or `resume` starts it;
 * `delete` is the SDK's `destroy` (stop and remove). The SDK has no client to
 * share: each handle holds its own connection to the VM, which `close`
 * detaches.
 */
export class MicrosandboxSandboxEnvironment implements StoppableSandboxEnvironment {
  readonly #options: MicrosandboxSandboxEnvironmentOptions;

  constructor(options: MicrosandboxSandboxEnvironmentOptions) {
    this.#options = options;
  }

  #name(chat: SandboxContext): string {
    return chatSandboxName(this.#options.namespace, chat);
  }

  #builder(sdk: MicrosandboxSdk, chat: SandboxContext): SandboxBuilder {
    const { configure, volumes, namespace } = this.#options;
    const workdir = this.#options.workdir ?? MICROSANDBOX_DEFAULT_DESTINATION;
    // `workdir()` alone fails boot validation when the image lacks the
    // directory, so patch it into the rootfs first.
    let builder = sdk.Sandbox.builder(this.#name(chat)).patch(
      (patch: PatchBuilder) => patch.mkdir(workdir),
    );
    if (configure) builder = configure(builder);
    for (const volume of volumes?.(chat) ?? []) {
      builder = builder.volume(volume.containerPath, (mount: MountBuilder) => {
        const source =
          volume.type === 'bind'
            ? mount.bind(volume.hostPath)
            : mount.namedWith(volume.name, 'existing');
        return volume.readOnly === false ? source : source.readonly();
      });
    }
    return builder
      .image(this.#options.image ?? MICROSANDBOX_DEFAULT_IMAGE)
      .labels(chatSandboxLabels(namespace, chat))
      .workdir(workdir)
      .shell('bash')
      .ephemeral(false)
      .detached(true);
  }

  async open(chat: SandboxContext): Promise<ChatSandbox> {
    const sdk = await importMicrosandbox();
    const workdir = this.#options.workdir ?? MICROSANDBOX_DEFAULT_DESTINATION;
    let vm: MicrosandboxVm;
    try {
      vm = await this.#builder(sdk, chat).connectOrCreate();
    } catch (error) {
      throw normalizeMicrosandboxError(error, sdk);
    }
    try {
      await vm.fs().mkdir(workdir);
      await assertMicrosandboxBash(vm);
    } catch (error) {
      await vm.detach();
      throw normalizeMicrosandboxError(error, sdk);
    }
    return this.#handle(sdk, chat, vm);
  }

  /** The SDK's `connectOrStart` of the chat's VM; never its create. */
  async resume(chat: SandboxContext): Promise<ChatSandbox> {
    const sdk = await importMicrosandbox();
    const name = this.#name(chat);
    let found;
    try {
      found = await sdk.Sandbox.get(name);
    } catch (error) {
      if (error instanceof sdk.SandboxNotFoundError) {
        throw new SandboxNotFoundError(name, { cause: error });
      }
      throw error;
    }
    return this.#handle(sdk, chat, await connectOrStart(sdk, name, found));
  }

  /**
   * The handle of the chat's `connected` VM, after readiness; a failed
   * readiness closes it.
   */
  async #handle(
    sdk: MicrosandboxSdk,
    chat: SandboxContext,
    connected: MicrosandboxVm,
  ): Promise<ChatSandbox> {
    let vm = connected;
    const name = this.#name(chat);
    const workdir = this.#options.workdir ?? MICROSANDBOX_DEFAULT_DESTINATION;
    const gone = (cause?: unknown) =>
      new SandboxNotFoundError(name, cause === undefined ? {} : { cause });
    // A held VM runs a command in another VM that took its name, without an
    // error, so the identity is checked before every operation.
    const current = async () => {
      let found;
      try {
        found = await sdk.Sandbox.get(name);
      } catch (error) {
        if (error instanceof sdk.SandboxNotFoundError) throw gone(error);
        throw error;
      }
      if (found.id !== vm.id) throw gone();
      return found;
    };
    const sandbox = chatSandboxHandle(
      chat.chatId,
      microsandboxSession({
        sdk,
        withVm: (operation) => operation(vm),
        workdir,
        commandTimeout: this.#options.commandTimeout,
      }),
      {
        assertCurrent: async () => {
          await current();
        },
        resume: async () => {
          const found = await current();
          if (found.status === 'running') return;
          const started = await connectOrStart(sdk, name, found);
          const previous = vm;
          vm = started;
          await previous.detach();
        },
        release: () => vm.detach(),
        defaultWorkingDirectory: workdir,
      },
    );
    if (this.#options.readiness) {
      await using onFailure = new AsyncDisposableStack();
      onFailure.defer(() => sandbox.close());
      await this.#options.readiness(sandbox);
      onFailure.move();
    }
    return sandbox;
  }

  /**
   * The SDK's `stopWithTimeout`, and its `kill` of a VM that does not shut
   * down within 8 seconds. A kill loses what the guest has not synced to its
   * root filesystem.
   */
  async stop(chat: SandboxContext): Promise<void> {
    const sdk = await importMicrosandbox();
    await unlessGone(sdk, async () => {
      const vm = await sdk.Sandbox.get(this.#name(chat));
      try {
        await shutDownOrKill(
          sdk,
          () => vm.stopWithTimeout(SHUTDOWN_BUDGET),
          () => vm.kill(),
        );
      } catch (error) {
        // To stop a VM that has already ended, microsandbox 0.7.16 reads
        // `/proc/<pid>/fd/99` of its last process. Linux refuses that read
        // until the parent has reaped the process, so the refusal is no failure
        // when the VM has ended. Remove this once the SDK's stop resolves then.
        if (
          !(error instanceof sdk.IoError) ||
          !PERMISSION_DENIED_MESSAGE.test(error.message)
        ) {
          throw error;
        }
        const { status } = await vm.refresh();
        if (status !== 'stopped' && status !== 'crashed') throw error;
      }
    });
  }

  /**
   * The SDK's `destroy`: stops a running VM, or kills one that does not shut
   * down within 8 seconds, and removes it; volumes stay.
   */
  async delete(chat: SandboxContext): Promise<void> {
    const sdk = await importMicrosandbox();
    await unlessGone(sdk, async () => {
      const vm = await sdk.Sandbox.get(this.#name(chat));
      await shutDownOrKill(
        sdk,
        () => vm.destroy({ timeoutMs: SHUTDOWN_BUDGET }),
        () => vm.destroy({ force: true }),
      );
    });
  }
}

/**
 * Runs `shutDown`, and `kill` when the VM did not end within its budget: the
 * SDK rejects then and leaves the VM running.
 */
async function shutDownOrKill(
  sdk: MicrosandboxSdk,
  shutDown: () => Promise<void>,
  kill: () => Promise<void>,
): Promise<void> {
  try {
    await shutDown();
  } catch (error) {
    if (!(error instanceof sdk.StopTimeoutError)) throw error;
    await kill();
  }
}

/**
 * Ends the VM of a one-off. An ephemeral VM removes itself when it shuts down,
 * and one that is killed cannot, so the kill also removes it.
 */
async function endOneOff(
  sdk: MicrosandboxSdk,
  vm: MicrosandboxVm,
): Promise<void> {
  await unlessGone(sdk, () =>
    shutDownOrKill(
      sdk,
      // As the SDK's own disposal, which has no budget, it ignores every other failure.
      () =>
        vm.stopWithTimeout(SHUTDOWN_BUDGET).catch((error: unknown) => {
          if (error instanceof sdk.StopTimeoutError) throw error;
        }),
      () => vm.destroy({ force: true }),
    ),
  );
}

/**
 * Connects to `found` when it runs, and starts it when it is created,
 * stopped or crashed. Rejects with `SandboxNotFoundError` when it is gone or
 * another VM took its name.
 */
async function connectOrStart(
  sdk: MicrosandboxSdk,
  name: string,
  found: Awaited<ReturnType<MicrosandboxSdk['Sandbox']['get']>>,
): Promise<MicrosandboxVm> {
  try {
    return await found.connectOrStart({ detached: true });
  } catch (error) {
    if (
      error instanceof sdk.SandboxNotFoundError ||
      error instanceof sdk.SandboxReplacedError
    ) {
      throw new SandboxNotFoundError(name, { cause: error });
    }
    throw error;
  }
}

/** Runs `operation`, and resolves when the VM it acts on is gone, even midway. */
async function unlessGone(
  sdk: MicrosandboxSdk,
  operation: () => Promise<void>,
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    if (!(error instanceof sdk.SandboxNotFoundError)) throw error;
  }
}

async function importMicrosandbox(): Promise<MicrosandboxSdk> {
  try {
    return await import('microsandbox');
  } catch (error) {
    throw new MicrosandboxNotAvailableError(toError(error));
  }
}

async function assertMicrosandboxBash(vm: MicrosandboxVm): Promise<void> {
  try {
    const result = await vm.exec('bash', ['-lc', ':']);
    if (result.code === 0) return;
    throw new Error(result.stderr() || `exit code ${result.code}`);
  } catch (error) {
    const err = toError(error);
    throw new MicrosandboxCreationError(
      `Bash is required to execute sandbox commands but could not be started: ${err.message}`,
      err,
    );
  }
}

function normalizeMicrosandboxError(
  error: unknown,
  sdk: MicrosandboxSdk,
): Error {
  const err = toError(error);
  if (err instanceof MicrosandboxSandboxError) return err;
  if (
    err instanceof sdk.LibkrunfwNotFoundError ||
    err instanceof sdk.RuntimeNotInstalledError ||
    err instanceof sdk.RuntimeIncompleteError
  ) {
    return new MicrosandboxNotAvailableError(err);
  }
  if (err instanceof sdk.MicrosandboxError) {
    return err;
  }
  return new MicrosandboxCreationError(err.message, err);
}

/**
 * The AI SDK sandbox session of a running microVM. File calls use the SDK's
 * filesystem; commands run through its exec stream, which gives live output,
 * stdin and a kill.
 */
function microsandboxSession({
  sdk,
  withVm,
  workdir,
  commandTimeout,
}: {
  sdk: MicrosandboxSdk;
  withVm: WithVm;
  workdir: string;
  commandTimeout?: number;
}): SandboxSession {
  const withFs = <T>(operation: (fs: SandboxFsOps) => Promise<T>) =>
    withVm((current) => operation(current.fs()));

  const isNotFound = (error: unknown) =>
    error instanceof sdk.SandboxFsOpsError &&
    NOT_FOUND_MESSAGE.test(error.message);

  const orNull = async <T>(operation: () => Promise<T>): Promise<T | null> => {
    try {
      return await operation();
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  };

  // The exec `cwd` must be absolute too: a relative one fails as
  // `spawn "bash": No such file or directory`.
  const resolve = (path: string) => resolveIn(workdir, path);

  const statAt = async (
    path: string,
  ): Promise<Experimental_SandboxFileStat | null> => {
    const metadata = await orNull(() => withFs((fs) => fs.stat(path)));
    if (!metadata) return null;
    const type = FILE_STAT_TYPES.find((known) => known === metadata.kind);
    if (!type) {
      throw new Error(
        `Failed to stat "${path}": unknown type "${metadata.kind}"`,
      );
    }
    return { type, size: metadata.size };
  };

  /**
   * Whether `path` can be read as a stream. `fs.readStream` opens a directory
   * and fails only at its first chunk (SDK 0.7.16), so a stat goes first to
   * reject the call itself.
   */
  const streamable = async (path: string): Promise<boolean> => {
    const stat = await statAt(path);
    if (stat?.type === 'directory') {
      throw new Error(`Cannot read "${path}": it is a directory.`);
    }
    return stat !== null;
  };

  /** `fs.write` creates no parents, so a missing parent is created on failure. */
  const withParents = async <T>(
    path: string,
    operation: (fs: SandboxFsOps) => Promise<T>,
  ): Promise<T> => {
    try {
      return await withFs(operation);
    } catch (error) {
      if (!isNotFound(error)) throw error;
      await withFs((fs) => fs.mkdir(posix.dirname(path)));
      return withFs(operation);
    }
  };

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
    const { command, workingDirectory, env, abortSignal, stdin } = options;
    abortSignal?.throwIfAborted();
    const handle = await withVm((current) =>
      current.execStreamWith('bash', (builder) => {
        builder
          .args(['-lc', command])
          .cwd(
            workingDirectory === undefined
              ? workdir
              : resolve(workingDirectory),
          );
        if (env) builder.envs(env);
        return stdin ? builder.stdinPipe() : builder.stdinNull();
      }),
    );
    const sink = stdin ? await handle.takeStdin() : null;

    const stdout = createByteReadable();
    const stderr = createByteReadable();
    let exited = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;

    const pump = async (): Promise<number> => {
      let code: number | undefined;
      for await (const event of handle) {
        if (event.kind === 'stdout') stdout.enqueue(event.data);
        else if (event.kind === 'stderr') stderr.enqueue(event.data);
        else if (event.kind === 'exited') code = event.code;
      }
      if (timedOut) {
        stderr.enqueue(new TextEncoder().encode('Command timed out'));
        return COMMAND_TIMEOUT_EXIT_CODE;
      }
      if (code === undefined) {
        throw new MicrosandboxSandboxError(
          `The command ended without an exit code: ${command}`,
        );
      }
      return code;
    };
    const exitCode = pump()
      .then(
        (code) => {
          stdout.close();
          stderr.close();
          return code;
        },
        async (error: unknown) => {
          const err = toError(error);
          stdout.error(err);
          stderr.error(err);
          // Kills the guest process the pump lost.
          await handle[Symbol.asyncDispose]();
          throw err;
        },
      )
      .finally(() => {
        exited = true;
        clearTimeout(timer);
      });
    exitCode.catch(() => {});

    const control = controlProcess({
      exitCode,
      // A kill after the exit fails with `execution_closed` instead of doing
      // nothing.
      kill: async () => {
        if (exited) return;
        await handle.kill().catch((error: unknown) => {
          if (!exited) throw error;
        });
      },
      abortSignal,
    });
    // The exec builder's `timeout()` stops a streamed command too, but its exit
    // code is -1, as for any signal, so the deadline is kept here to tell a
    // timeout apart.
    const timeout = commandTimeoutIfSet(commandTimeout);
    if (timeout !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        void control.kill().catch((error: unknown) => {
          process.emitWarning(new TimeoutKillWarning(error, command));
        });
      }, timeout).unref();
    }

    return {
      stdout: stdout.stream,
      stderr: stderr.stream,
      ...(sink
        ? {
            stdin: new WritableStream<Uint8Array>({
              write: (chunk) => sink.write(chunk),
              close: () => sink.close(),
              abort: () => sink.close(),
            }),
          }
        : {}),
      ...control,
    };
  }

  const readBinaryFile: SandboxSession['readBinaryFile'] = async ({
    path,
    abortSignal,
  }) => {
    abortSignal?.throwIfAborted();
    const target = resolve(path);
    return orNull(() => withFs((fs) => fs.read(target)));
  };

  const writeBinaryFile: SandboxSession['writeBinaryFile'] = async ({
    path,
    content,
    abortSignal,
  }) => {
    abortSignal?.throwIfAborted();
    const target = resolve(path);
    await withParents(target, (fs) => fs.write(target, content));
  };

  return {
    description: `Commands run through bash -lc in a Microsandbox microVM, starting in ${workdir}.`,
    run: async (options) =>
      collect(await spawn(options), options.maxOutputLength),
    spawn,
    readBinaryFile,
    readFile: async ({ path, abortSignal }) => {
      abortSignal?.throwIfAborted();
      const target = resolve(path);
      if (!(await streamable(target))) return null;
      const stream = await orNull(() => withFs((fs) => fs.readStream(target)));
      return stream && ReadableStream.from(stream);
    },
    writeBinaryFile,
    writeFile: async ({ path, content, abortSignal }) => {
      abortSignal?.throwIfAborted();
      const target = resolve(path);
      await using sink = await withParents(target, (fs) =>
        fs.writeStream(target),
      );
      for await (const chunk of content) await sink.write(chunk);
      await sink.close();
    },
    ...textCalls({ readBinaryFile, writeBinaryFile }),
    stat: async ({ path, abortSignal }) => {
      abortSignal?.throwIfAborted();
      return statAt(resolve(path));
    },
    listDirectory: async ({ path, abortSignal }) => {
      abortSignal?.throwIfAborted();
      const target = resolve(path);
      try {
        const entries = await withFs((fs) => fs.list(target));
        return entries.map((entry) => ({
          name: posix.basename(entry.path),
          type: entry.kind,
        }));
      } catch (error) {
        // A file and a path under a file both fail with ENOTDIR; only the
        // file exists.
        if (!isNotFound(error) || (await statAt(target))) throw error;
        return null;
      }
    },
    deleteFile: async ({ path, abortSignal }) => {
      abortSignal?.throwIfAborted();
      try {
        await withFs((fs) => fs.remove(resolve(path)));
        return true;
      } catch (error) {
        if (isNotFound(error)) return false;
        throw error;
      }
    },
  };
}

function toError(error: unknown): Error {
  return Error.isError(error) ? error : new Error(String(error));
}
