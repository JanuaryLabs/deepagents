import { createHash, hash, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';

import type {
  ChatContainerEngine,
  ChatEngineContainer,
  CommonSandboxOptions,
  ContainerEngine,
  EngineContainer,
  SandboxVolume,
  TemplateContainerEngine,
  UnstartedChatContainerEngine,
} from './container-engine.ts';
import {
  chatContainerSandbox,
  containerSession,
  validateEnv,
} from './container-session.ts';
import { type Installer } from './installers/installer.ts';
import { guardSession } from './session.ts';
import {
  type DisposableSandbox,
  SandboxNotFoundError,
  type SandboxTemplateOptions,
} from './types.ts';

/** Records a cleanup failure on the error that started the cleanup. */
function suppress(originalError: unknown, cleanupError: unknown): void {
  if (!Error.isError(originalError)) return;
  const suppressed: unknown[] =
    'suppressed' in originalError && Array.isArray(originalError.suppressed)
      ? originalError.suppressed
      : [];
  Object.assign(originalError, { suppressed: [...suppressed, cleanupError] });
}

/**
 * The existing chat container `name`, running: started when it is stopped,
 * unpaused when it is paused. Rejects with `SandboxNotFoundError` when there
 * is none, or when it goes between the find and the start. Never creates one.
 */
export async function resumeChatContainer(
  engine: ChatContainerEngine,
  name: string,
): Promise<ChatEngineContainer> {
  const found = await engine.find(name);
  if (!found) throw new SandboxNotFoundError(name);
  await found.resume();
  return found;
}

/**
 * Template Method base for sandbox creation strategies, shared across engines.
 * Subclasses choose the image and define post-start configuration; the base owns
 * the container lifecycle (create, volumes, disposal) and delegates every
 * engine operation to the injected {@link ContainerEngine}. Typed to
 * {@link CommonSandboxOptions} so the skeleton can never read an engine-only
 * knob.
 */
export abstract class ContainerSandboxStrategy<
  TOpts extends CommonSandboxOptions = CommonSandboxOptions,
  TEngine extends ContainerEngine<TOpts> = ContainerEngine<TOpts>,
> {
  protected engine: TEngine;
  protected opts: TOpts;
  protected volumes: SandboxVolume[];
  protected workdir: string;
  private createdVolumes = new Set<string>();

  constructor(opts: TOpts, engine: TEngine) {
    this.opts = opts;
    this.engine = engine;
    validateEnv(opts.env, engine.errors);
    const { volumes = [], workdir = '/workspace' } = opts;
    this.volumes = volumes;
    this.workdir = workdir;
  }

  /**
   * Creates a one-off sandbox in a container of its own, which nothing else
   * reaches. On failure, everything it made is released and the engine is
   * disposed.
   */
  async create(): Promise<DisposableSandbox> {
    let container: EngineContainer | undefined;

    try {
      const image = await this.getImage();
      container = await this.acquireContainer(image);
      await this.engine.ensureWorkdir(container, this.workdir);
      await this.configure(container, image);
      await this.assertBashAvailable(container);
    } catch (error) {
      if (container) {
        await this.release(container).catch((stopError: unknown) =>
          suppress(error, stopError),
        );
      }
      await this.cleanupCreatedVolumes().catch((cleanupError: unknown) =>
        suppress(error, cleanupError),
      );
      await this.engine.dispose();
      throw error;
    }

    const sandbox = this.createSandboxMethods(container);
    if (this.opts.readiness) {
      await using onFailure = new AsyncDisposableStack();
      onFailure.defer(() => sandbox.dispose());
      await this.opts.readiness(sandbox);
      onFailure.move();
    }
    return sandbox;
  }

  /**
   * The running chat container `name`: unpaused or started when it exists,
   * created with `labels` and configured when it does not. A create that
   * another caller won takes the winner's container. A container this call
   * created and could not configure is removed. The engine stays open.
   */
  async openChat(
    this: ContainerSandboxStrategy<TOpts, ChatContainerEngine<TOpts>>,
    name: string,
    labels: Record<string, string>,
  ): Promise<ChatEngineContainer> {
    try {
      return await resumeChatContainer(this.engine, name);
    } catch (error) {
      if (!(error instanceof SandboxNotFoundError)) throw error;
    }

    const image = await this.getImage();
    await this.prepareVolumes();
    const { created, container } = await this.engine.createChat(
      image,
      name,
      this.opts,
      this.workdir,
      labels,
    );
    if (!created) {
      await container.resume();
      return container;
    }
    try {
      await this.engine.ensureWorkdir(container, this.workdir);
      await this.configure(container, image);
      await this.assertBashAvailable(container);
    } catch (error) {
      await container
        .remove()
        .catch((removeError: unknown) => suppress(error, removeError));
      throw error;
    }
    return container;
  }

  /**
   * The chat container `name` as it is, whatever its state: created with
   * `labels` and not started when there is none. Runs no configuration,
   * which needs the container to run; the engine stays open.
   */
  async unstartedChat(
    this: ContainerSandboxStrategy<TOpts, UnstartedChatContainerEngine<TOpts>>,
    name: string,
    labels: Record<string, string>,
  ): Promise<ChatEngineContainer> {
    const found = await this.engine.find(name);
    if (found) return found;
    const image = await this.getImage();
    await this.prepareVolumes();
    return this.engine.createUnstartedChat(
      image,
      name,
      this.opts,
      this.workdir,
      labels,
    );
  }

  /**
   * The template of `key` on this strategy's image, `sandbox-template:<hash>`
   * of the image, `identity` and `key`: given when the engine has it, built
   * otherwise. One build of a template runs at a time on the engine: it runs
   * `prepare` in a build container, commits that to the template and removes
   * it, and the others wait for its end and look again, so a build that failed
   * or whose process was killed leaves the key to the next. A build that this
   * process loses before the end of `prepare` rejects at once and commits
   * nothing; one that it loses later rejects or gives a complete template. The
   * build container mounts no volume and runs no `readiness`.
   */
  async buildTemplate(
    this: ContainerSandboxStrategy<TOpts, TemplateContainerEngine<TOpts>>,
    input: SandboxTemplateOptions,
    identity: string | undefined,
  ): Promise<string> {
    const { key, signal } = input;
    const image = await this.getImage();
    const digest = hash(
      'sha256',
      JSON.stringify([image, identity ?? '', key]),
    ).slice(0, 24);
    const template = `sandbox-template:${digest}`;
    signal?.throwIfAborted();
    // Predicting check, not EAFP: the trial is a build that runs `prepare`.
    if (await this.engine.imageExists(template)) return template;
    await using build = await this.engine.acquireBuild(
      `sandbox-template-${digest}`,
      image,
      this.opts,
      signal,
    );
    // Another build can have committed it since the look.
    if (await this.engine.imageExists(template)) return template;
    const container = await build.run(this.workdir);
    await using onEnd = new AsyncDisposableStack();
    onEnd.defer(() => container.remove());
    await this.engine.ensureWorkdir(container, this.workdir);
    await this.configure(container, image);
    await this.assertBashAvailable(container);
    {
      await using sandbox = chatContainerSandbox(
        container,
        this.engine.errors,
        container.name,
        async () => {},
      );
      const lost = Promise.withResolvers<never>();
      using _onLost = addAbortListener(build.lost, () => {
        lost.reject(build.lost.reason);
      });
      await Promise.race([input.prepare(sandbox), lost.promise]);
    }
    signal?.throwIfAborted();
    await container.commit(template, signal);
    return template;
  }

  /** Runs the one-off's container under a generated name. */
  protected async acquireContainer(image: string): Promise<EngineContainer> {
    const name = `sandbox-${randomUUID().slice(0, 8)}`;
    await this.prepareVolumes();
    const result = await this.engine.run(image, name, this.opts, this.workdir);
    if (result.created) return result.container;
    await this.cleanupCreatedVolumes();
    throw this.engine.errors.generic(
      `Container name "${name}" is already in use`,
    );
  }

  protected async prepareVolumes(): Promise<void> {
    this.validateVolumes();

    for (const volume of this.volumes) {
      if (volume.type !== 'volume') {
        continue;
      }

      const lifecycle = volume.lifecycle ?? 'external';
      const exists = await this.engine.volumeExists(volume.name);
      if (lifecycle === 'external') {
        if (!exists) {
          throw this.engine.errors.volumeInspect(
            volume.name,
            'volume does not exist',
          );
        }
        continue;
      }

      if (exists) {
        throw this.engine.errors.volumeCreate(
          volume.name,
          'managed volume already exists',
        );
      }

      await this.engine.createVolume(volume, this.opts);
      if (volume.removeOnDispose !== false) {
        this.createdVolumes.add(volume.name);
      }
    }
  }

  protected validateVolumes(): void {
    const containerPaths = new Set<string>();

    for (const volume of this.volumes) {
      const source = volume.type === 'bind' ? volume.hostPath : volume.name;

      if (!volume.containerPath.startsWith('/')) {
        throw this.engine.errors.volumePath(
          source,
          volume.containerPath,
          'containerPath must be absolute',
        );
      }
      this.validateMountValue('containerPath', volume.containerPath, volume);

      if (containerPaths.has(volume.containerPath)) {
        throw this.engine.errors.volumePath(
          source,
          volume.containerPath,
          'containerPath must be unique',
        );
      }
      containerPaths.add(volume.containerPath);

      if (volume.type === 'bind') {
        this.validateMountValue('hostPath', volume.hostPath, volume);
        if (this.engine.bindMountsOnClient && !existsSync(volume.hostPath)) {
          throw this.engine.errors.volumePath(
            volume.hostPath,
            volume.containerPath,
            'hostPath does not exist on host',
          );
        }
        continue;
      }

      if (!/^[A-Z0-9][\w.-]*$/i.test(volume.name)) {
        throw this.engine.errors.volumePath(
          volume.name,
          volume.containerPath,
          'volume name must start with an alphanumeric character and contain only letters, numbers, underscore, period, or hyphen',
        );
      }
      if (volume.subPath !== undefined && volume.subPath !== '') {
        this.validateMountValue('subPath', volume.subPath, volume);
      }

      if ((volume.lifecycle ?? 'external') === 'external') {
        if (
          (volume.driver !== undefined && volume.driver !== '') ||
          volume.driverOptions
        ) {
          throw this.engine.errors.volumePath(
            volume.name,
            volume.containerPath,
            'driver and driverOptions require lifecycle "managed"',
          );
        }
      }
    }
  }

  private validateMountValue(
    field: 'hostPath' | 'containerPath' | 'subPath',
    value: string,
    volume: SandboxVolume,
  ): void {
    if (!value.includes(',')) {
      return;
    }
    const source = volume.type === 'bind' ? volume.hostPath : volume.name;
    throw this.engine.errors.volumePath(
      source,
      volume.containerPath,
      `${field} must not contain commas`,
    );
  }

  private async cleanupCreatedVolumes(): Promise<void> {
    const volumes = [...this.createdVolumes].reverse();
    for (const volume of volumes) {
      await this.engine.removeVolume(volume);
      this.createdVolumes.delete(volume);
    }
  }

  /** Ends a container that this sandbox created: stops it, by default. */
  protected release(container: EngineContainer): Promise<void> {
    return container.stop();
  }

  private async assertBashAvailable(container: EngineContainer): Promise<void> {
    const result = await container.exec(['bash', '-lc', ':']);
    if (result.exitCode === 0) return;
    const detail = result.stderr.trim() || result.stdout.trim();
    throw this.engine.errors.generic(
      `Bash is required to execute sandbox commands but could not be started${detail ? `: ${detail}` : '.'}`,
      container.name,
    );
  }

  /**
   * The one-off's session and its `dispose`, which runs once. Once `dispose`
   * is called, every operation rejects with an Error that names the sandbox,
   * never with `SandboxNotFoundError`: using a disposed sandbox is a bug in
   * its owner, not a sandbox that is gone. Before that, the container's
   * `assertCurrent` runs before every operation, for an engine that has one.
   */
  protected createSandboxMethods(
    container: EngineContainer,
  ): DisposableSandbox {
    const { session, release } = guardSession(
      containerSession(container, this.engine.errors),
      {
        release: async () => {
          try {
            await this.release(container);
            await this.cleanupCreatedVolumes();
          } finally {
            await this.engine.dispose();
          }
        },
        releasedMessage: `The sandbox "${container.name}" is disposed.`,
        assertCurrent: () => container.assertCurrent?.(),
      },
    );
    return Object.assign(session, {
      dispose: release,
      [Symbol.asyncDispose]: release,
    });
  }

  protected abstract getImage(): Promise<string>;
  protected abstract configure(
    container: EngineContainer,
    image: string,
  ): Promise<void>;
}

/**
 * Starts a vanilla image and runs the supplied installers in order. Shared by
 * both engines — the post-start installer context comes from the engine's
 * container, so the same class drives Docker and Apple `container` installs.
 */
export class RuntimeStrategy<
  TOpts extends CommonSandboxOptions = CommonSandboxOptions,
  TEngine extends ContainerEngine<TOpts> = ContainerEngine<TOpts>,
> extends ContainerSandboxStrategy<TOpts, TEngine> {
  private image: string;
  private installers: Installer[];

  constructor(
    opts: TOpts,
    engine: TEngine,
    mode: { image: string; installers: Installer[] },
  ) {
    super(opts, engine);
    this.image = mode.image;
    this.installers = mode.installers;
  }

  protected async getImage(): Promise<string> {
    return this.image;
  }

  protected async configure(
    container: EngineContainer,
    image: string,
  ): Promise<void> {
    const ctx = container.installerContext(image);
    for (const installer of this.installers) {
      await installer.install(ctx);
    }
  }
}

/**
 * Builds a custom image from a Dockerfile (content-hash caching), delegating the
 * build invocation to `engine.buildImage`. Shared by both engines — the tag
 * computation and existence check are common; only the build dialect differs.
 * Runs no post-start configuration — the Dockerfile defines the image.
 */
export class ContainerfileStrategy<
  TOpts extends CommonSandboxOptions = CommonSandboxOptions,
  TEngine extends ContainerEngine<TOpts> = ContainerEngine<TOpts>,
> extends ContainerSandboxStrategy<TOpts, TEngine> {
  private dockerfile: string;
  private dockerContext: string;
  private showBuildLogs: boolean;
  private identity?: string;

  constructor(
    opts: TOpts,
    engine: TEngine,
    mode: {
      dockerfile: string;
      context: string;
      showBuildLogs: boolean;
      identity?: string;
    },
  ) {
    super(opts, engine);
    this.dockerfile = mode.dockerfile;
    this.dockerContext = mode.context;
    this.showBuildLogs = mode.showBuildLogs;
    this.identity = mode.identity;
  }

  protected async getImage(): Promise<string> {
    const content = this.dockerfile.includes('\n')
      ? this.dockerfile
      : readFileSync(this.dockerfile, 'utf-8');
    // Fold the platform/arch identity into the cache key so a native build and
    // an emulated cross-arch build of the same Dockerfile don't collide.
    const tag = `sandbox-${createHash('sha256')
      .update(content)
      .update(this.identity ?? '')
      .digest('hex')
      .slice(0, 12)}`;
    if (!(await this.engine.imageExists(tag))) {
      await this.engine.buildImage({
        tag,
        dockerfile: this.dockerfile,
        context: this.dockerContext,
        showBuildLogs: this.showBuildLogs,
        identity: this.identity,
      });
    }
    return tag;
  }

  protected async configure(): Promise<void> {}
}
