import type { Experimental_SandboxFileStat } from '@ai-sdk/provider-utils';
import {
  BindSourceNotFoundError,
  ConnectionFailedError,
  type Container,
  type ContainerConfig,
  type ContainerCreateRequest,
  type ContainerInspectResponse,
  ContainerNotFoundError,
  ContainerNotRunningError,
  type ContainerPathStat,
  type ContainerProcess,
  type Containers,
  type Created,
  Docker,
  DockerEngineError,
  DockerError,
  type Environment,
  type ExecConfig,
  type ExecResult,
  type HostConfig,
  ImageNotFoundError,
  type Mount,
  NameConflictError,
  NotAFileError,
  type OwnedContainer,
  PathNotFoundError,
} from '@zukhruf/docker';
import {
  type DockerLease,
  DockerLeases,
  LeaseLostError,
} from '@zukhruf/docker-lease';
import spawn, { SubprocessError } from 'nano-spawn';
import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import pMemoize from 'p-memoize';

import type {
  ChatEngineContainer,
  ChatSandboxVolume,
  CommonSandboxOptions,
  ContainerErrorFactory,
  EngineContainer,
  EngineExecOptions,
  EngineProcess,
  EngineProcessOptions,
  EngineSpawnOptions,
  ImageBuildSpec,
  RunResult,
  SandboxBindVolume,
  SandboxNamedVolume,
  SandboxVolume,
  TemplateBuild,
  TemplateContainerEngine,
  TemplateEngineContainer,
  UnstartedChatContainerEngine,
} from '../container-engine.ts';
import {
  ContainerSandboxStrategy,
  ContainerfileStrategy,
  RuntimeStrategy,
  resumeChatContainer,
} from '../container-sandbox.ts';
import {
  chatContainerSandbox,
  containerSession,
  readFileOverExec,
  statOverExec,
  validateEnv,
  writeFileOverExec,
} from '../container-session.ts';
import {
  type Installer,
  type InstallerContext,
  createInstallerContext,
} from '../installers/installer.ts';
import {
  chatSandboxLabels,
  chatSandboxName,
  createByteReadable,
  guardFiles,
} from '../session.ts';
import {
  type ChatSandbox,
  type CommandResult,
  type DisposableSandbox,
  type SandboxContext,
  type SandboxFiles,
  type SandboxFilesEnvironment,
  SandboxNotFoundError,
  SandboxNotRunningError,
  type SandboxTemplateEnvironment,
  SandboxTemplateNotFoundError,
  type SandboxTemplateOptions,
} from '../types.ts';
import {
  ComposeStartError,
  ContainerCreationError,
  DockerNotAvailableError,
  DockerSandboxError,
  DockerfileBuildError,
  VolumeCreateError,
  VolumeInspectError,
  VolumePathError,
  VolumeRemoveError,
} from './docker-sandbox-errors.ts';

export type {
  SandboxBindVolume as DockerBindVolume,
  SandboxNamedVolume as DockerNamedVolume,
  SandboxVolume as DockerSandboxVolume,
} from '../container-engine.ts';
export {
  ComposeStartError,
  ContainerCreationError,
  DockerNotAvailableError,
  DockerSandboxError,
  DockerfileBuildError,
  VolumeCreateError,
  VolumeInspectError,
  VolumePathError,
  VolumeRemoveError,
} from './docker-sandbox-errors.ts';

/**
 * The part of the Engine API create body that a Docker sandbox passes through:
 * every field the sandbox does not own. The sandbox sets `Image` from `image`
 * or `dockerfile`, `WorkingDir` from `workdir`, `Env` from `env` and `Cmd`
 * from `command`. `HostConfig.AutoRemove` is always on for a one-off, and
 * `HostConfig.Mounts` comes from `volumes`. `Labels` also go on the managed
 * volumes that the sandbox creates.
 */
export type DockerContainerConfig = Omit<
  ContainerCreateRequest,
  'Image' | 'WorkingDir' | 'Env' | 'Cmd' | 'HostConfig'
> & {
  HostConfig?: Omit<HostConfig, 'AutoRemove' | 'Mounts'>;
};

/** What the Docker engine reads, beside what the shared skeleton reads. */
export interface DockerCommonOptions extends CommonSandboxOptions {
  /**
   * The environment whose `DOCKER_HOST`, `DOCKER_CONTEXT` and `DOCKER_CONFIG`
   * select the engine, as they do for the Docker CLI. Default: `process.env`.
   */
  environment?: Environment;
  volumes?: SandboxVolume[];
  /** Container execution timeout in milliseconds; excludes Docker/SSH connection setup. */
  commandTimeout?: number;
  /**
   * The platform of the container (e.g. `'linux/amd64'`), emulated when it
   * differs from the engine's. The Dockerfile strategy also builds for it and
   * folds it into the image-build cache key.
   */
  platform?: string;
  /**
   * The create body of the container, as `@zukhruf/docker` takes it: limits,
   * capabilities, user, network, devices, OCI runtime. The sandbox adds no
   * limit of its own, so the engine's defaults apply to what this leaves out.
   */
  container?: DockerContainerConfig;
}

export interface RuntimeSandboxOptions extends DockerCommonOptions {
  /** Docker image to use (default: `'bash:5.3-alpine3.24'`). */
  image?: string;
  /**
   * Ordered list of installers run after the container starts. Use
   * `pkg([...])`, `urlBinary({...})`, `npm(...)`, `pip(...)`,
   * `githubRelease({...})`, or any custom `Installer` subclass.
   */
  installers?: Installer[];
}

export interface DockerfileSandboxOptions extends DockerCommonOptions {
  /** Inline Dockerfile content (contains `\n`) or a path. */
  dockerfile: string;
  /** Build context directory (default: `'.'`). */
  context?: string;
  /**
   * Stream `docker build` output to the parent stdio instead of buffering it.
   * A Dockerfile build (e.g. `npm ci` + a project build) can take minutes and
   * otherwise runs silently. Default `false`.
   */
  showBuildLogs?: boolean;
}

export interface ComposeSandboxOptions {
  /**
   * The environment whose `DOCKER_HOST`, `DOCKER_CONTEXT` and `DOCKER_CONFIG`
   * select the engine, as they do for the Docker CLI. Default: `process.env`.
   */
  environment?: Environment;
  compose: string;
  service: string;
  /** Container execution timeout in milliseconds; excludes Docker/SSH connection setup. */
  commandTimeout?: number;
}

export type DockerSandboxOptions =
  RuntimeSandboxOptions | DockerfileSandboxOptions | ComposeSandboxOptions;

export function isDockerfileOptions(
  opts: DockerSandboxOptions,
): opts is DockerfileSandboxOptions {
  return 'dockerfile' in opts;
}

export function isComposeOptions(
  opts: DockerSandboxOptions,
): opts is ComposeSandboxOptions {
  return 'compose' in opts;
}

function mount(volume: SandboxVolume): Mount {
  const ReadOnly = volume.readOnly !== false;
  if (volume.type === 'bind') {
    return {
      Type: 'bind',
      Source: volume.hostPath,
      Target: volume.containerPath,
      ReadOnly,
    };
  }
  return {
    Type: 'volume',
    Source: volume.name,
    Target: volume.containerPath,
    ReadOnly,
    ...((volume.subPath !== undefined && volume.subPath !== '') || volume.noCopy
      ? {
          VolumeOptions: {
            ...(volume.subPath !== undefined && volume.subPath !== ''
              ? { Subpath: volume.subPath }
              : {}),
            ...(volume.noCopy ? { NoCopy: true } : {}),
          },
        }
      : {}),
  };
}

/**
 * How long a container lives: removed when it stops, kept for its chat, or
 * ended with the lease whose process namespace it runs in and then removed.
 */
type ContainerLifetime =
  | { kind: 'one-off' }
  | { kind: 'chat'; labels: Record<string, string> }
  | { kind: 'build'; leaseId: string };

/** The part of the host configuration that the lifetime of a container sets. */
function lifetimeHostConfig(lifetime: ContainerLifetime): HostConfig {
  switch (lifetime.kind) {
    case 'one-off':
      return { AutoRemove: true };
    case 'chat':
      // A chat container lives for days: tini as PID 1 reaps the processes
      // that killed commands leave behind, and passes `docker stop` on.
      return { AutoRemove: false, Init: true };
    case 'build':
      // The kernel ends each process of a namespace when its first one ends.
      // The engine refuses AutoRemove with a restart policy, which is for the
      // chat containers of the environment.
      return {
        AutoRemove: true,
        PidMode: `container:${lifetime.leaseId}`,
        RestartPolicy: { Name: 'no' },
      };
  }
}

/** The body of `POST /containers/create` for a sandbox container. */
function containerCreateRequest(
  image: string,
  opts: DockerCommonOptions,
  workdir: string,
  lifetime: ContainerLifetime,
): ContainerCreateRequest {
  const { HostConfig, ...config } = opts.container ?? {};
  return {
    ...config,
    ...(lifetime.kind === 'chat'
      ? { Labels: { ...config.Labels, ...lifetime.labels } }
      : {}),
    Image: image,
    WorkingDir: workdir,
    Env: Object.entries(opts.env ?? {}).map(
      ([key, value]) => `${key}=${value}`,
    ),
    ...(opts.command === undefined
      ? { Cmd: ['tail', '-f', '/dev/null'] }
      : opts.command === null || opts.command.length === 0
        ? {}
        : { Cmd: [...opts.command] }),
    HostConfig: {
      ...HostConfig,
      ...lifetimeHostConfig(lifetime),
      Mounts: (opts.volumes ?? []).map(mount),
    },
  };
}

/**
 * Where the images of an engine's containers come from: `'registry'` pulls a
 * missing one, as `docker run` does; `'templates'` are images this engine
 * built, which no registry has, so a missing one is
 * {@link SandboxTemplateNotFoundError} and never a pull of the same name.
 */
export type DockerEngineImages = 'registry' | 'templates';

/** Maps an unreachable engine to {@link DockerNotAvailableError}. */
function unavailable(error: unknown): never {
  if (error instanceof ConnectionFailedError) {
    throw new DockerNotAvailableError();
  }
  throw error;
}

/** Docker Desktop reports bind sources as VM paths and resolves macOS's root symlinks. */
function isBindSource(reported: string, hostPath: string): boolean {
  const canonical = hostPath.replace(/^\/(tmp|var|etc)(?=\/|$)/, '/private/$1');
  return [hostPath, `/host_mnt${hostPath}`, `/host_mnt${canonical}`].includes(
    reported,
  );
}

const dockerErrors: ContainerErrorFactory = {
  generic: (message, containerId) =>
    new DockerSandboxError(message, containerId),
  volumePath: (source, containerPath, reason) =>
    new VolumePathError(source, containerPath, reason),
  volumeInspect: (name, reason) => new VolumeInspectError(name, reason),
  volumeCreate: (name, reason) => new VolumeCreateError(name, reason),
};

/** The output of a container process as two streams and an exit. */
function engineProcess(process: ContainerProcess): EngineProcess {
  const streams = {
    stdout: createByteReadable(),
    stderr: createByteReadable(),
  };

  const exitCode = (async (): Promise<number> => {
    try {
      for await (const { stream, data } of process) {
        streams[stream].enqueue(data);
      }
    } catch (error) {
      streams.stdout.error(error);
      streams.stderr.error(error);
      throw error;
    }
    streams.stdout.close();
    streams.stderr.close();
    return process.exitCode;
  })();

  return {
    stdout: streams.stdout.stream,
    stderr: streams.stderr.stream,
    ...(process.stdin ? { stdin: process.stdin } : {}),
    exitCode,
  };
}

/** The kernel filesystems, which the archive requests cannot reach. */
const KERNEL_FILESYSTEMS = ['/proc', '/sys', '/dev'];

/** Where the files of a container are, for the archive requests. */
interface FileLayout {
  /** Relative sandbox paths resolve here, as they do in an exec's shell. */
  workdir: string;
  /** Paths only an exec reaches: tmpfs mounts and the kernel filesystems. */
  execOnly: string[];
}

/** The layout of a container from its configuration, as created or inspected. */
function fileLayout(
  config: ContainerConfig | undefined,
  hostConfig: HostConfig | undefined,
): FileLayout {
  const workdir = config?.WorkingDir ?? '';
  return {
    workdir: workdir === '' ? '/' : workdir,
    execOnly: [...KERNEL_FILESYSTEMS, ...Object.keys(hostConfig?.Tmpfs ?? {})],
  };
}

function failureReason(error: unknown): string {
  return Error.isError(error) ? error.message : String(error);
}

/**
 * As with `docker exec`: a command the engine cannot run is a failed
 * command, not a thrown error.
 */
function failedCommand(error: unknown): CommandResult {
  if (!(error instanceof DockerError)) throw error;
  return { stdout: '', stderr: error.message, exitCode: 1 };
}

/**
 * Why the kernel starts no process in the container, or undefined when it
 * starts one. It starts none in a process namespace that ended, though the
 * engine's record can say for a moment after that end that the container still
 * runs, and none in a container that is paused or at its limit of processes.
 */
async function startRefusal(
  container: Container,
  signal: AbortSignal | undefined,
): Promise<DockerEngineError | ExecResult | undefined> {
  try {
    const result = await container.exec(
      { Cmd: ['sh', '-c', 'exit 0'] },
      { signal },
    );
    return result.exitCode === 0 ? undefined : result;
  } catch (error) {
    if (error instanceof DockerEngineError) return error;
    return unavailable(error);
  }
}

/**
 * The engine answers 500 for a path under a file and for a symbolic link loop,
 * and an answer to the stat has no body to tell them apart. The shell can.
 */
function isUnexplainedFailure(error: unknown): boolean {
  return error instanceof DockerEngineError && error.status === 500;
}

/** The kind of a path, from the type bits of Go's FileMode in `ContainerPathStat.mode`. */
function fileType(mode: number): Experimental_SandboxFileStat['type'] {
  const DIRECTORY = 0x80000000;
  const LINK_DEVICE_PIPE_SOCKET_IRREGULAR = 0x0f280000;
  if ((mode & DIRECTORY) !== 0) return 'directory';
  return (mode & LINK_DEVICE_PIPE_SOCKET_IRREGULAR) === 0 ? 'file' : 'other';
}

/** A sandbox container on the Docker engine. */
class DockerContainer implements EngineContainer {
  readonly name: string;
  readonly workdir: string;
  readonly commandTimeout: number | undefined;
  readonly #container: Container;
  readonly #execOnly: string[];
  readonly #autoRemove: boolean;

  constructor(
    name: string,
    container: Container,
    layout: FileLayout,
    commandTimeout: number | undefined,
    autoRemove: boolean,
  ) {
    this.name = name;
    this.workdir = layout.workdir;
    this.commandTimeout = commandTimeout;
    this.#container = container;
    this.#execOnly = layout.execOnly;
    this.#autoRemove = autoRemove;
  }

  /** A removed container is a sandbox that no longer exists, whichever request finds it. */
  #notFound(error: unknown): unknown {
    return error instanceof ContainerNotFoundError
      ? new SandboxNotFoundError(this.name, { cause: error })
      : error;
  }

  #config(
    argv: string[],
    { workingDirectory, env = {} }: EngineProcessOptions,
  ): ExecConfig {
    return {
      Cmd: argv,
      Env: Object.entries(env).map(([key, value]) => `${key}=${value}`),
      ...(workingDirectory !== undefined && workingDirectory !== ''
        ? { WorkingDir: workingDirectory }
        : {}),
    };
  }

  async #exec(
    argv: string[],
    options: EngineExecOptions,
  ): Promise<CommandResult> {
    try {
      const { stdout, stderr, exitCode } = await this.#container.exec(
        this.#config(argv, options),
        { signal: options.signal, stdin: options.stdin },
      );
      return { stdout, stderr, exitCode };
    } catch (error) {
      throw this.#notFound(error);
    }
  }

  async exec(
    argv: string[],
    options: EngineExecOptions = {},
  ): Promise<CommandResult> {
    try {
      return await this.#exec(argv, options);
    } catch (error) {
      return failedCommand(error);
    }
  }

  /**
   * The commands of a file call at `path` that no archive request serves. A
   * container that does not run refuses them with
   * {@link SandboxNotRunningError}, never a failed command, so a file call
   * of a stopped container never reads as a missing or unreadable path.
   */
  #fileCommands(path: string): Pick<EngineContainer, 'exec'> {
    return {
      exec: async (argv, options = {}) => {
        try {
          return await this.#exec(argv, options);
        } catch (error) {
          if (error instanceof ContainerNotRunningError) {
            throw new SandboxNotRunningError(this.name, path, {
              cause: error,
            });
          }
          return failedCommand(error);
        }
      },
    };
  }

  async spawn(
    argv: string[],
    options: EngineSpawnOptions,
  ): Promise<EngineProcess> {
    try {
      return engineProcess(
        await this.#container.spawn(this.#config(argv, options), {
          stdin: options.stdin,
        }),
      );
    } catch (error) {
      throw this.#notFound(error);
    }
  }

  #resolve(path: string): string {
    return posix.resolve(this.workdir, path);
  }

  /** The archive requests cannot reach a tmpfs mount or a kernel filesystem. */
  #isExecOnly(path: string): boolean {
    return this.#execOnly.some(
      (root) => path === root || path.startsWith(`${root}/`),
    );
  }

  /** The stat after symbolic links, which the engine's stat does not follow. */
  async #followLinks(
    path: string,
    signal: AbortSignal | undefined,
  ): Promise<{ path: string; stat: ContainerPathStat } | undefined> {
    let target = path;
    for (;;) {
      const stat = await this.#container.stat(target, { signal });
      if (!stat) return undefined;
      if (stat.linkTarget === '') return { path: target, stat };
      target = posix.resolve(posix.dirname(target), stat.linkTarget);
    }
  }

  async #isLinkOrUnstatable(
    path: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    try {
      const stat = await this.#container.stat(path, { signal });
      return stat !== undefined && stat.linkTarget !== '';
    } catch (error) {
      if (isUnexplainedFailure(error)) return true;
      throw this.#notFound(error);
    }
  }

  async readFile(
    path: string,
    signal: AbortSignal | undefined,
  ): Promise<Uint8Array | null> {
    try {
      return await this.#readFile(path, signal);
    } catch (error) {
      throw this.#notFound(error);
    }
  }

  async #readFile(
    path: string,
    signal: AbortSignal | undefined,
  ): Promise<Uint8Array | null> {
    const target = this.#resolve(path);
    if (this.#isExecOnly(target)) {
      return readFileOverExec(this.#fileCommands(target), target, signal);
    }
    try {
      return await this.#container.readFile(target, { signal });
    } catch (error) {
      if (error instanceof PathNotFoundError) return null;
      if (isUnexplainedFailure(error)) {
        return readFileOverExec(this.#fileCommands(target), target, signal);
      }
      if (!(error instanceof NotAFileError && error.kind === 'symlink')) {
        throw error;
      }
    }
    const followed = await this.#followLinks(target, signal);
    return followed
      ? this.#container.readFile(followed.path, { signal })
      : null;
  }

  async stat(
    path: string,
    signal: AbortSignal | undefined,
  ): Promise<Experimental_SandboxFileStat | null> {
    const target = this.#resolve(path);
    if (this.#isExecOnly(target))
      return statOverExec(this.#fileCommands(target), target, signal);
    try {
      const followed = await this.#followLinks(target, signal);
      if (followed) {
        return { type: fileType(followed.stat.mode), size: followed.stat.size };
      }
      // The engine's stat answers a missing container as a missing path.
      await this.#container.inspect({ signal });
      return null;
    } catch (error) {
      if (isUnexplainedFailure(error)) {
        return statOverExec(this.#fileCommands(target), target, signal);
      }
      throw this.#notFound(error);
    }
  }

  async writeFile(
    path: string,
    content: Uint8Array,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const target = this.#resolve(path);
    // Predicting check, not EAFP: the archive PUT silently replaces a symbolic
    // link, while shell redirection writes through it.
    if (
      this.#isExecOnly(target) ||
      (await this.#isLinkOrUnstatable(target, signal))
    ) {
      return writeFileOverExec(
        this.#fileCommands(target),
        target,
        content,
        signal,
      );
    }
    try {
      await this.#container.writeFiles([{ path: target, data: content }], {
        signal,
        copyUIDGID: true,
      });
    } catch (error) {
      if (error instanceof ContainerNotFoundError) throw this.#notFound(error);
      throw new Error(
        `Failed to write file "${path}": ${failureReason(error)}`,
        { cause: error },
      );
    }
  }

  installerContext(image: string): InstallerContext {
    return createInstallerContext(
      {
        // Installers run with `sh -c`, before the sandbox knows Bash exists.
        exec: (command) => this.exec(['sh', '-c', command]),
        SandboxError: DockerSandboxError,
      },
      this.name,
      image,
    );
  }

  async stop(): Promise<void> {
    try {
      await this.#container.stop();
      // Stop returns while the engine still removes an AutoRemove container,
      // which holds its volumes and bind mounts until then.
      if (this.#autoRemove) {
        const { Error: failure } = await this.#container.wait({
          condition: 'removed',
        });
        if (failure?.Message !== undefined && failure.Message !== '') {
          throw new DockerSandboxError(
            `Failed to remove container "${this.name}": ${failure.Message}`,
            this.name,
          );
        }
      }
    } catch (error) {
      // The container is gone: AutoRemove removed it, or something outside the
      // sandbox removed it first.
      if (error instanceof ContainerNotFoundError) return;
      throw error;
    }
  }
}

/** The container of a chat, which the engine keeps when it stops. */
class DockerChatContainer
  extends DockerContainer
  implements ChatEngineContainer
{
  readonly #container: Container;
  readonly #containers: Containers;

  constructor(
    name: string,
    container: Container,
    layout: FileLayout,
    commandTimeout: number | undefined,
    containers: Containers,
  ) {
    super(name, container, layout, commandTimeout, false);
    this.#container = container;
    this.#containers = containers;
  }

  /** Inspects by name, so a container that now has the name is not this one. */
  async resume(): Promise<void> {
    const info = await this.#containers.inspect(this.name).catch(unavailable);
    const state = info?.State?.Status;
    if (
      info?.Id !== this.#container.id ||
      state === 'removing' ||
      state === 'dead'
    ) {
      throw new SandboxNotFoundError(this.name);
    }
    try {
      if (state === 'paused') await this.#container.unpause();
      else if (state === 'created' || state === 'exited') {
        await this.#container.start();
      }
    } catch (error) {
      if (error instanceof ContainerNotFoundError) {
        throw new SandboxNotFoundError(this.name, { cause: error });
      }
      unavailable(error);
    }
  }

  async remove(): Promise<void> {
    await this.#container.remove({ force: true, v: true }).catch(unavailable);
  }
}

/** The container of the template build `leaseName`, which runs in the process namespace of `lease`. */
class DockerBuildContainer
  extends DockerChatContainer
  implements TemplateEngineContainer
{
  readonly #container: Container;
  readonly #containers: Containers;
  readonly #lease: DockerLease;
  readonly #leaseName: string;

  constructor(
    name: string,
    container: Container,
    layout: FileLayout,
    commandTimeout: number | undefined,
    containers: Containers,
    lease: DockerLease,
    leaseName: string,
  ) {
    super(name, container, layout, commandTimeout, containers);
    this.#container = container;
    this.#containers = containers;
    this.#lease = lease;
    this.#leaseName = leaseName;
  }

  async commit(reference: string, signal: AbortSignal | undefined) {
    const refusal = await startRefusal(this.#container, signal);
    if (refusal) {
      const error = dockerErrors.generic(
        `No command starts in the build container "${this.name}" before its commit`,
      );
      error.cause = refusal;
      throw await this.#failure(error, signal);
    }
    try {
      await this.#container.commit({ reference, signal });
    } catch (error) {
      if (!(error instanceof DockerEngineError)) unavailable(error);
      throw await this.#failure(error, signal);
    }
  }

  /** The loss of the lease because of `error`, or `error` when the lease did not end. */
  async #failure(
    error: Error,
    signal: AbortSignal | undefined,
  ): Promise<Error> {
    const lease = await this.#containers
      .find(this.#lease.id, { signal })
      .catch(unavailable);
    return lease && !(await startRefusal(lease, signal))
      ? error
      : new LeaseLostError(this.#leaseName, { cause: error });
  }
}

/**
 * The Docker engine, reached through the Engine API of `@zukhruf/docker`. It
 * selects the engine that the Docker CLI selects (`DOCKER_HOST`,
 * `DOCKER_CONTEXT`, the current context), so a remote SSH context works as it
 * does for the CLI. Image builds and Compose stay on the CLI, sent to the same
 * engine through `docker.cliEnvironment`.
 */
export class DockerEngine
  implements
    UnstartedChatContainerEngine<DockerCommonOptions>,
    TemplateContainerEngine<DockerCommonOptions>
{
  readonly bindMountsOnClient = false;
  readonly defaultImage = 'bash:5.3-alpine3.24';
  readonly errors = dockerErrors;
  readonly docker: Docker;
  /** The environment of a docker CLI process that targets this engine. */
  readonly cliEnv: NodeJS.ProcessEnv;
  readonly #commandTimeout: number | undefined;
  readonly #images: DockerEngineImages;

  private constructor(
    docker: Docker,
    commandTimeout: number | undefined,
    images: DockerEngineImages,
  ) {
    this.docker = docker;
    this.cliEnv = { ...process.env, ...docker.cliEnvironment };
    this.#commandTimeout = commandTimeout;
    this.#images = images;
  }

  /**
   * Connects to the engine that the Docker CLI selects from `environment`.
   * `commandTimeout` bounds each command of the sandbox's containers;
   * `images` says where the images of its containers come from.
   */
  static async connect(
    environment: Environment,
    commandTimeout: number | undefined,
    images: DockerEngineImages,
  ): Promise<DockerEngine> {
    // The sandbox runs real containers, so the waits of the engine client and
    // the time of the files that it writes come from the real clock; no
    // caller has another clock to give.
    const docker = await Docker.connect({
      clock: globalThis,
      environment,
    }).catch(unavailable);
    return new DockerEngine(docker, commandTimeout, images);
  }

  /** A sandbox container handle for a container of this engine. */
  container(
    name: string,
    container: Container,
    info: ContainerInspectResponse,
  ): DockerContainer {
    return new DockerContainer(
      name,
      container,
      fileLayout(info.Config, info.HostConfig),
      this.#commandTimeout,
      info.HostConfig?.AutoRemove === true,
    );
  }

  #chatContainer(
    name: string,
    container: Container,
    info: ContainerInspectResponse,
  ): DockerChatContainer {
    return new DockerChatContainer(
      name,
      container,
      fileLayout(info.Config, info.HostConfig),
      this.#commandTimeout,
      this.docker.containers,
    );
  }

  async find(name: string): Promise<DockerChatContainer | undefined> {
    const found = await this.docker.containers.find(name).catch(unavailable);
    if (!found) return undefined;
    const info = await found.inspect().catch((error: unknown) => {
      if (error instanceof ContainerNotFoundError) return undefined;
      unavailable(error);
    });
    return info && this.#chatContainer(name, found, info);
  }

  async createChat(
    image: string,
    name: string,
    opts: DockerCommonOptions,
    workdir: string,
    labels: Record<string, string>,
  ): Promise<{ created: boolean; container: DockerChatContainer }> {
    return this.#chat(
      name,
      await this.#createAndStart(image, name, opts, workdir, {
        kind: 'chat',
        labels,
      }),
    );
  }

  /** `docker create` of the chat's container, never `docker start`: the archive requests reach its files as created. */
  async createUnstartedChat(
    image: string,
    name: string,
    opts: DockerCommonOptions,
    workdir: string,
    labels: Record<string, string>,
  ): Promise<DockerChatContainer> {
    const { container } = await this.#chat(
      name,
      await this.#createOrGet(image, name, opts, workdir, {
        kind: 'chat',
        labels,
      }),
    );
    return container;
  }

  /**
   * The build `name` is a lease of `@zukhruf/docker-lease`: a small container
   * of `image` that the engine removes when this process ends, also when it is
   * killed. The container of the build, `<name>-build`, runs in the process
   * namespace of the lease, so the kernel ends it with the lease.
   */
  async acquireBuild(
    name: string,
    image: string,
    opts: DockerCommonOptions,
    signal: AbortSignal | undefined,
  ): Promise<TemplateBuild> {
    const leases = new DockerLeases({ docker: this.docker, image });
    const lease = await this.#withImage(image, opts.platform, signal, () =>
      leases.acquire(name, { signal }),
    ).catch((error: unknown) => {
      signal?.throwIfAborted();
      throw this.#runError(error, image, []);
    });
    return {
      lost: lease.signal,
      run: (workdir) => this.#runBuild(name, lease, image, opts, workdir),
      [Symbol.asyncDispose]: () => lease[Symbol.asyncDispose](),
    };
  }

  async #runBuild(
    leaseName: string,
    lease: DockerLease,
    image: string,
    opts: DockerCommonOptions,
    workdir: string,
  ): Promise<DockerBuildContainer> {
    const name = `${leaseName}-build`;
    // Only the holder of the lease uses the name, so a container that has it is
    // of a build that ended: killed before the start, or not removed yet.
    const left = await this.docker.containers.find(name).catch(unavailable);
    await left?.remove({ force: true, v: true }).catch(unavailable);
    const result = await this.#createAndStart(image, name, opts, workdir, {
      kind: 'build',
      leaseId: lease.id,
    });
    if (!result.created) {
      throw new ContainerCreationError(
        `Container name "${name}" is already in use`,
        image,
      );
    }
    const info = await this.#inspect(result);
    return new DockerBuildContainer(
      name,
      result.container,
      fileLayout(info.Config, info.HostConfig),
      this.#commandTimeout,
      this.docker.containers,
      lease,
      leaseName,
    );
  }

  /** The chat container of a create. */
  async #chat(
    name: string,
    result: Created<'container', OwnedContainer, Container>,
  ): Promise<{ created: boolean; container: DockerChatContainer }> {
    const info = await this.#inspect(result);
    return {
      created: result.created,
      container: this.#chatContainer(name, result.container, info),
    };
  }

  /** The inspect of a create; a container that this call created is removed when it fails. */
  async #inspect(
    result: Created<'container', OwnedContainer, Container>,
  ): Promise<ContainerInspectResponse> {
    try {
      return await result.container.inspect();
    } catch (error) {
      if (result.created) await result.container[Symbol.asyncDispose]();
      unavailable(error);
    }
  }

  async run(
    image: string,
    name: string,
    opts: DockerCommonOptions,
    workdir: string,
  ): Promise<RunResult> {
    const result = await this.#createAndStart(image, name, opts, workdir, {
      kind: 'one-off',
    });
    if (!result.created) return { created: false };
    const started = result.container;
    try {
      return {
        created: true,
        // The image's own USER and WORKDIR are in the inspect, not the body.
        container: this.container(name, started, await started.inspect()),
      };
    } catch (error) {
      await started[Symbol.asyncDispose]();
      throw error;
    }
  }

  /**
   * Creates and starts the container, or gives the one that another caller
   * has under the name, as it is.
   */
  async #createAndStart(
    image: string,
    name: string,
    opts: DockerCommonOptions,
    workdir: string,
    lifetime: ContainerLifetime,
  ): Promise<Created<'container', OwnedContainer, Container>> {
    const result = await this.#createOrGet(
      image,
      name,
      opts,
      workdir,
      lifetime,
    );
    if (!result.created) return result;
    try {
      await result.container.start();
    } catch (error) {
      await result.container[Symbol.asyncDispose]();
      throw this.#runError(error, image, opts.volumes ?? []);
    }
    return result;
  }

  /**
   * Creates the container without starting it, or gives the one that
   * another caller has under the name, as it is.
   */
  async #createOrGet(
    image: string,
    name: string,
    opts: DockerCommonOptions,
    workdir: string,
    lifetime: ContainerLifetime,
  ): Promise<Created<'container', OwnedContainer, Container>> {
    try {
      const body = containerCreateRequest(image, opts, workdir, lifetime);
      return await this.#withImage(image, opts.platform, undefined, () =>
        this.docker.containers.createOrGet(body, {
          name,
          platform: opts.platform,
        }),
      );
    } catch (error) {
      throw this.#runError(error, image, opts.volumes ?? []);
    }
  }

  /** Runs `create`, and once more after a pull of `image` when the engine does not have it. */
  async #withImage<T>(
    image: string,
    platform: string | undefined,
    signal: AbortSignal | undefined,
    create: () => Promise<T>,
  ): Promise<T> {
    try {
      return await create();
    } catch (error) {
      if (!(error instanceof ImageNotFoundError)) throw error;
      if (this.#images === 'templates') {
        throw new SandboxTemplateNotFoundError(image, { cause: error });
      }
    }
    await this.docker.images.pull(image, { platform, signal });
    return create();
  }

  #runError(error: unknown, image: string, volumes: SandboxVolume[]): Error {
    if (error instanceof SandboxTemplateNotFoundError) return error;
    if (error instanceof ConnectionFailedError) {
      return new DockerNotAvailableError();
    }
    if (error instanceof BindSourceNotFoundError) {
      const volume = volumes.find(
        (candidate): candidate is SandboxBindVolume =>
          candidate.type === 'bind' &&
          isBindSource(error.source, candidate.hostPath),
      );
      if (volume) {
        return new VolumePathError(
          volume.hostPath,
          volume.containerPath,
          'hostPath does not exist on host',
        );
      }
    }
    return new ContainerCreationError(
      failureReason(error),
      image,
      Error.isError(error) ? error : undefined,
    );
  }

  async volumeExists(name: string): Promise<boolean> {
    try {
      return (await this.docker.volumes.find(name)) !== undefined;
    } catch (error) {
      if (error instanceof ConnectionFailedError) {
        throw new DockerNotAvailableError();
      }
      throw new VolumeInspectError(name, failureReason(error));
    }
  }

  async createVolume(
    volume: SandboxNamedVolume,
    opts: DockerCommonOptions,
  ): Promise<void> {
    try {
      await this.docker.volumes.create({
        Name: volume.name,
        Labels: opts.container?.Labels,
        ...(volume.driver !== undefined && volume.driver !== ''
          ? { Driver: volume.driver }
          : {}),
        DriverOpts: volume.driverOptions ?? {},
      });
    } catch (error) {
      if (error instanceof ConnectionFailedError) {
        throw new DockerNotAvailableError();
      }
      throw new VolumeCreateError(
        volume.name,
        error instanceof NameConflictError
          ? 'managed volume already exists'
          : failureReason(error),
      );
    }
  }

  async removeVolume(name: string): Promise<void> {
    try {
      await this.docker.volumes.find(name).then((volume) => volume?.remove());
    } catch (error) {
      if (error instanceof ConnectionFailedError) {
        throw new DockerNotAvailableError();
      }
      throw new VolumeRemoveError(name, failureReason(error));
    }
  }

  async ensureWorkdir(): Promise<void> {}

  async imageExists(tag: string): Promise<boolean> {
    return (await this.docker.images.inspect(tag)) !== undefined;
  }

  /** An inline Dockerfile goes to `docker build -f -` on stdin. */
  async buildImage(spec: ImageBuildSpec): Promise<void> {
    const inline = spec.dockerfile.includes('\n');
    try {
      await spawn(
        'docker',
        [
          'build',
          ...(spec.identity !== undefined && spec.identity !== ''
            ? ['--platform', spec.identity]
            : []),
          '-t',
          spec.tag,
          '-f',
          inline ? '-' : spec.dockerfile,
          spec.context,
        ],
        {
          stdin: inline ? { string: spec.dockerfile } : 'inherit',
          stdout: spec.showBuildLogs ? 'inherit' : 'ignore',
          stderr: spec.showBuildLogs ? 'inherit' : 'pipe',
          env: this.cliEnv,
        },
      );
    } catch (error) {
      // nano-spawn names a CLI that could not start only in the cause.
      throw new DockerfileBuildError(
        error instanceof SubprocessError
          ? error.stderr || failureReason(error.cause ?? error)
          : failureReason(error),
      );
    }
  }

  dispose(): Promise<void> {
    return this.docker[Symbol.asyncDispose]();
  }
}

export interface ComposeStrategyArgs {
  compose: string;
  service: string;
}

/**
 * Manages multi-container environments via `docker compose`. Docker-only — the
 * stack starts and stops through the Compose CLI, sent to the engine of
 * `engine`; commands and files reach the named service's container through
 * the Engine API. `dispose()` brings the whole stack down.
 */
export class ComposeStrategy extends ContainerSandboxStrategy<DockerCommonOptions> {
  private projectName: string;
  private composeFile: string;
  private service: string;
  private dockerEngine: DockerEngine;

  constructor(args: ComposeStrategyArgs, engine: DockerEngine) {
    super({}, engine);
    this.dockerEngine = engine;
    this.composeFile = args.compose;
    this.service = args.service;
    this.projectName = `sandbox-${hash('sha256', readFileSync(this.composeFile, 'utf-8')).slice(0, 8)}`;
  }

  private compose(command: string[]): Promise<unknown> {
    return spawn(
      'docker',
      ['compose', '-f', this.composeFile, '-p', this.projectName, ...command],
      { env: this.dockerEngine.cliEnv },
    );
  }

  protected async getImage(): Promise<string> {
    return '';
  }

  protected override async acquireContainer(): Promise<DockerContainer> {
    try {
      await this.compose(['up', '-d']);
    } catch (error) {
      throw new ComposeStartError(
        this.composeFile,
        (error instanceof SubprocessError && error.stderr) ||
          failureReason(error),
      );
    }

    const { containers } = this.dockerEngine.docker;
    const summaries = await containers.list({
      filters: {
        label: [
          `com.docker.compose.project=${this.projectName}`,
          `com.docker.compose.service=${this.service}`,
        ],
      },
    });
    const summary = summaries.at(0);
    const container = summary && (await containers.find(summary.Id));
    if (!container) {
      await using down = new AsyncDisposableStack();
      down.defer(async () => {
        await this.compose(['down']);
      });
      throw new ComposeStartError(
        this.composeFile,
        `service "${this.service}" has no running container`,
      );
    }
    return this.dockerEngine.container(
      this.projectName,
      container,
      await container.inspect(),
    );
  }

  protected async configure(): Promise<void> {
    // Compose file is the source of truth.
  }

  protected override async release(): Promise<void> {
    await this.compose(['down']);
  }
}

/**
 * The create body that a chat container passes through. The environment also
 * owns `HostConfig.Init`, and `Labels` get the chat's labels, which win.
 */
export type DockerChatContainerConfig = Omit<
  DockerContainerConfig,
  'HostConfig'
> & {
  HostConfig?: Omit<NonNullable<DockerContainerConfig['HostConfig']>, 'Init'>;
};

/** What a chat environment takes beside a backend's options. */
interface DockerChatOptions {
  /**
   * With a chat's id, names that chat's container. Two environments with the
   * same namespace on one engine reach the same containers; give each app or
   * deployment its own.
   */
  namespace: string;
  /**
   * The volumes of a chat's container, given when `open` creates it. Its
   * durable files belong here: the rest is lost when the container is deleted.
   */
  volumes?: (chat: SandboxContext) => ChatSandboxVolume[];
  container?: DockerChatContainerConfig;
}

type ChatEnvironmentBase<T extends DockerCommonOptions> = Omit<
  T,
  'volumes' | 'container'
> &
  DockerChatOptions;

/**
 * The options of a {@link DockerSandboxEnvironment}: an image, or a Dockerfile
 * that builds one. A chat container has no installers: a second worker could
 * attach to it before they finish, so what it needs belongs in its image.
 */
export type DockerSandboxEnvironmentOptions =
  | (ChatEnvironmentBase<Omit<RuntimeSandboxOptions, 'installers'>> & {
      dockerfile?: never;
    })
  | (ChatEnvironmentBase<DockerfileSandboxOptions> & { image?: never });

/**
 * Chat containers on the Docker engine that `environment` selects
 * (`DOCKER_HOST`, a context, `ssh://`). A chat's container is named from the
 * namespace and the chat's id, and carries the labels
 * `deepagents.sandbox.namespace` and `deepagents.sandbox.chat`. It has no
 * AutoRemove, so `stop` (`docker stop`) keeps it and its files, and the next
 * `open` or `resume` starts it; `delete` is `docker rm -f`. Its PID 1 is the
 * engine's init, which reaps what killed commands leave behind. The open
 * handles share one engine client, which the first `open` connects and the
 * last `close` closes.
 */
export class DockerSandboxEnvironment
  implements SandboxTemplateEnvironment, SandboxFilesEnvironment
{
  readonly #options: DockerSandboxEnvironmentOptions;
  /** The image a missing chat container is created from, in place of the options' base. */
  #template: string | undefined;
  /** The connected engine, while something holds it; concurrent connects share one. */
  readonly #connected = new Map<undefined, DockerEngine>();
  readonly #connect = pMemoize(
    () =>
      DockerEngine.connect(
        this.#options.environment ?? process.env,
        this.#options.commandTimeout,
        this.#template === undefined ? 'registry' : 'templates',
      ),
    { cache: this.#connected },
  );
  #holders = 0;

  constructor(options: DockerSandboxEnvironmentOptions) {
    validateEnv(options.env, dockerErrors);
    this.#options = options;
  }

  async #acquire(): Promise<DockerEngine> {
    this.#holders++;
    try {
      return await this.#connect();
    } catch (error) {
      this.#holders--;
      throw error;
    }
  }

  /** The last holder closes the engine, and the next acquire connects again. */
  async #release(): Promise<void> {
    if (--this.#holders > 0) return;
    const engines = [...this.#connected.values()];
    this.#connected.clear();
    for (const engine of engines) await engine.dispose();
  }

  async #withEngine<T>(fn: (engine: DockerEngine) => Promise<T>): Promise<T> {
    const engine = await this.#acquire();
    try {
      return await fn(engine);
    } finally {
      await this.#release();
    }
  }

  #strategy(
    engine: DockerEngine,
    volumes: SandboxVolume[],
  ): ContainerSandboxStrategy<DockerCommonOptions, DockerEngine> {
    const options = this.#options;
    const opts = { ...options, volumes };
    if (this.#template !== undefined) {
      return new RuntimeStrategy(opts, engine, {
        image: this.#template,
        installers: [],
      });
    }
    if (options.dockerfile !== undefined) {
      return new ContainerfileStrategy(opts, engine, {
        dockerfile: options.dockerfile,
        context: options.context ?? '.',
        showBuildLogs: options.showBuildLogs ?? false,
        identity: options.platform,
      });
    }
    return new RuntimeStrategy(opts, engine, {
      image: options.image ?? engine.defaultImage,
      installers: [],
    });
  }

  #volumes(chat: SandboxContext): SandboxVolume[] {
    return this.#options.volumes?.(chat) ?? [];
  }

  open(chat: SandboxContext): Promise<ChatSandbox> {
    return this.#handle(chat, (engine) =>
      this.#strategy(engine, this.#volumes(chat)).openChat(
        chatSandboxName(this.#options.namespace, chat),
        chatSandboxLabels(this.#options.namespace, chat),
      ),
    );
  }

  /** `docker start` or `docker unpause` of the chat's container; never `docker create`. */
  resume(chat: SandboxContext): Promise<ChatSandbox> {
    return this.#handle(chat, (engine) =>
      resumeChatContainer(
        engine,
        chatSandboxName(this.#options.namespace, chat),
      ),
    );
  }

  /** `docker create`, never `docker start`, when the chat has no container. */
  async create(chat: SandboxContext): Promise<void> {
    await this.#withEngine((engine) =>
      this.#strategy(engine, this.#volumes(chat)).unstartedChat(
        chatSandboxName(this.#options.namespace, chat),
        chatSandboxLabels(this.#options.namespace, chat),
      ),
    );
  }

  /**
   * The chat container's files through the Engine API's archive requests,
   * which reach a container that is stopped or was never started; never
   * `docker create` or `docker start`. A tmpfs mount and the kernel
   * filesystems need a command, so a call there rejects with
   * `SandboxNotRunningError` while the container does not run. Runs no
   * `readiness`, which needs the container to run.
   */
  async files(chat: SandboxContext): Promise<SandboxFiles> {
    const engine = await this.#acquire();
    let container: ChatEngineContainer;
    try {
      const name = chatSandboxName(this.#options.namespace, chat);
      const found = await engine.find(name);
      if (!found) throw new SandboxNotFoundError(name);
      container = found;
    } catch (error) {
      await this.#release();
      throw error;
    }
    return guardFiles(containerSession(container, dockerErrors), {
      release: () => this.#release(),
      releasedMessage: `The files handle of chat "${chat.chatId}" is closed.`,
    });
  }

  /**
   * Holds the engine for the handle of the container `reach` gives, and runs
   * readiness on it. The engine is released when `reach` rejects, and the
   * handle closed when readiness does.
   */
  async #handle(
    chat: SandboxContext,
    reach: (engine: DockerEngine) => Promise<ChatEngineContainer>,
  ): Promise<ChatSandbox> {
    const engine = await this.#acquire();
    let container: ChatEngineContainer;
    try {
      container = await reach(engine);
    } catch (error) {
      await this.#release();
      throw error;
    }
    const sandbox = chatContainerSandbox(
      container,
      dockerErrors,
      chat.chatId,
      () => this.#release(),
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
   * `docker commit` of a build container, named
   * `sandbox-template-<hash>-build` after its template, that `prepare` set
   * up from this environment's image or Dockerfile image, and the template
   * `sandbox-template:<hash>` folds that image, `platform` and `key`. The
   * template lives on the engine that built it. The build needs `sh`, `cat`,
   * `head`, `timeout` and `mkfifo` in that image. When another process, such
   * as `prepare`, ends its lease before the end of `prepare`, it makes no
   * template and rejects with `LeaseLostError` of `@zukhruf/docker-lease`, or
   * with the error of `prepare` when that comes first; a lease that ends later
   * gives a `LeaseLostError` or a complete template. The build container ends
   * with this process, so its `PidMode`, `Init` and `RestartPolicy` are not
   * those of this environment's `container`.
   */
  buildTemplate(options: SandboxTemplateOptions): Promise<string> {
    return this.#withEngine((engine) =>
      this.#strategy(engine, []).buildTemplate(options, this.#options.platform),
    );
  }

  /**
   * The same options, whose `open` and `create` create a missing chat
   * container from `template` and never pull it.
   */
  withTemplate(template: string): DockerSandboxEnvironment {
    const environment = new DockerSandboxEnvironment(this.#options);
    environment.#template = template;
    return environment;
  }

  /** `docker stop` with the engine's grace, which the init cuts short. */
  async stop(chat: SandboxContext): Promise<void> {
    await this.#withEngine(async (engine) => {
      const found = await engine.docker.containers
        .find(chatSandboxName(this.#options.namespace, chat))
        .catch(unavailable);
      await found?.stop().catch((error: unknown) => {
        if (error instanceof ContainerNotFoundError) return;
        unavailable(error);
      });
    });
  }

  /** `docker rm -f` with the container's anonymous volumes; named volumes stay. */
  async delete(chat: SandboxContext): Promise<void> {
    await this.#withEngine(async (engine) => {
      const found = await engine.find(
        chatSandboxName(this.#options.namespace, chat),
      );
      await found?.remove();
    });
  }
}

/**
 * Create a one-off Docker sandbox: a container under a generated name, which
 * nothing else reaches. `dispose()` stops and removes it, and every operation
 * rejects once `dispose()` is called. A container that outlives the process
 * is a chat's, from a {@link DockerSandboxEnvironment}.
 *
 * @example Runtime with installers
 * ```ts
 * import { npm, pkg, urlBinary } from '@deepagents/sandbox';
 * import { createDockerSandbox } from '@deepagents/sandbox/docker';
 *
 * const sandbox = await createDockerSandbox({
 *   image: 'bash:5.3-alpine3.24',
 *   installers: [
 *     pkg(['curl', 'jq']),
 *     urlBinary({ name: 'presenterm', url: {...} }),
 *     npm('prettier', { ensureRuntime: true }),
 *   ],
 * });
 * ```
 *
 * @example Dockerfile
 * ```ts
 * const sandbox = await createDockerSandbox({
 *   dockerfile: `
 *     FROM bash:5.3-alpine3.24
 *     RUN apk add --no-cache curl jq
 *   `,
 * });
 * ```
 *
 * @example Compose
 * ```ts
 * const sandbox = await createDockerSandbox({
 *   compose: './docker-compose.yml',
 *   service: 'app',
 * });
 * ```
 */
export async function createDockerSandbox(
  options: DockerSandboxOptions = {},
): Promise<DisposableSandbox> {
  if (!isComposeOptions(options)) {
    validateEnv(options.env, dockerErrors);
  }
  const engine = await DockerEngine.connect(
    options.environment ?? process.env,
    options.commandTimeout,
    'registry',
  );
  let strategy: ContainerSandboxStrategy<DockerCommonOptions>;
  try {
    if (isComposeOptions(options)) {
      strategy = new ComposeStrategy(
        { compose: options.compose, service: options.service },
        engine,
      );
    } else if (isDockerfileOptions(options)) {
      strategy = new ContainerfileStrategy(options, engine, {
        dockerfile: options.dockerfile,
        context: options.context ?? '.',
        showBuildLogs: options.showBuildLogs ?? false,
        identity: options.platform,
      });
    } else {
      strategy = new RuntimeStrategy(options, engine, {
        image: options.image ?? engine.defaultImage,
        installers: options.installers ?? [],
      });
    }
  } catch (error) {
    await engine.dispose();
    throw error;
  }
  return strategy.create();
}

/**
 * Run a function with a Docker sandbox; the container is disposed on
 * completion (success or thrown).
 */
export async function useSandbox<T>(
  options: DockerSandboxOptions,
  fn: (sandbox: DisposableSandbox) => Promise<T>,
): Promise<T> {
  await using sandbox = await createDockerSandbox(options);

  return await fn(sandbox);
}
