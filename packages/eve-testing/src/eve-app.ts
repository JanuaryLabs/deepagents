import { type TemporaryDirectory, TemporaryFiles } from '@zukhruf/fs';
import {
  Command,
  ExitError,
  type Process,
  ProcessEndedError,
} from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';
import { cp, readFile, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';

export interface EveAppSource {
  /** The app root: its `agent/`, its world module and the package.json that `eve build` reads. */
  readonly root: string;
  /** Folders copied over the root in order, each replacing the files it holds. */
  readonly overlays?: readonly string[];
}

export interface BuildOptions {
  readonly env: NodeJS.ProcessEnv;
  /** `eve build --skip-sandbox-prewarm`: the sandbox provider's `prepare` does not run. */
  readonly skipSandboxPrewarm: boolean;
  readonly signal: AbortSignal;
}

/** One `eve start` process, ready to serve; disposal stops its process group. */
export type ServedEve = Process<'pipe', 'pipe', 'pipe'> & {
  readonly origin: string;
  readonly port: number;
};

/**
 * What the copy of the root leaves out: what a build makes or an install
 * puts there, and the tsconfig.json of a workspace member, whose `extends`
 * names a file outside the root that the temporary directory does not have
 * (eve build then fails with TSCONFIG_ERROR).
 */
const leftOut = new Set(['node_modules', '.eve', '.output', 'tsconfig.json']);
const listening = /Listening on:?\s+(https?:\/\/\S+)/;

/**
 * Builds the app with `eve build` in a temporary directory, so builds of one
 * root run side by side and `.eve/` stays out of the repo. The directory links
 * the `node_modules` that holds the root's `eve`.
 */
export async function buildEveApp(
  source: EveAppSource,
  { env, skipSandboxPrewarm, signal }: BuildOptions,
): Promise<EveApp> {
  await using resources = new AsyncDisposableStack();
  const directory = resources.use(
    await new TemporaryFiles().directory('eve-app-'),
  );
  await cp(source.root, directory.path, {
    recursive: true,
    filter: (from) => !leftOut.has(relative(source.root, from)),
  });
  for (const overlay of source.overlays ?? []) {
    await cp(overlay, directory.path, { recursive: true });
  }
  const manifest = createRequire(join(source.root, 'package.json')).resolve(
    'eve/package.json',
  );
  await symlink(
    dirname(dirname(manifest)),
    join(directory.path, 'node_modules'),
  );
  const eve = join(dirname(manifest), eveBin(await readFile(manifest, 'utf8')));
  const build = await eveCommand(
    eve,
    directory.path,
    ['build', ...(skipSandboxPrewarm ? ['--skip-sandbox-prewarm'] : [])],
    env,
  ).run({ signal });
  if (build.exitCode !== 0) throw new ExitError('eve build', build);
  resources.move();
  return new EveApp(directory, eve);
}

/** The path of the `eve` CLI that eve's `package.json` names, relative to it. */
function eveBin(manifest: string): string {
  const parsed: unknown = JSON.parse(manifest);
  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    'bin' in parsed &&
    typeof parsed.bin === 'object' &&
    parsed.bin !== null &&
    'eve' in parsed.bin &&
    typeof parsed.bin.eve === 'string'
  ) {
    return parsed.bin.eve;
  }
  throw new Error("eve's package.json names no `eve` bin");
}

/** An app that `buildEveApp` built; disposal removes its directory. */
export class EveApp implements AsyncDisposable {
  readonly #directory: TemporaryDirectory;
  readonly #eve: string;

  constructor(directory: TemporaryDirectory, eve: string) {
    this.#directory = directory;
    this.#eve = eve;
  }

  /** The directory the app was built in. */
  get path(): string {
    return this.#directory.path;
  }

  /**
   * `eve start` on a port eve picks, ready once `/eve/v1/health` answers. eve
   * binds the port only once its server has booted, so another process can
   * take it first (#8977): a start that ends with EADDRINUSE starts again,
   * until the signal aborts.
   */
  async serve(env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<ServedEve> {
    for (;;) {
      await using resources = new AsyncDisposableStack();
      let started: Process<'pipe', 'pipe', 'pipe'>;
      try {
        started = resources.use(
          await this.command(0, env).start({
            ready: { line: listening },
            signal,
          }),
        );
      } catch (error) {
        if (
          error instanceof ProcessEndedError &&
          error.stderr.includes('listen EADDRINUSE')
        ) {
          continue;
        }
        throw error;
      }
      const origin = await listeningOrigin(started);
      await waitFor(
        async () => {
          const health = await fetch(`${origin}/eve/v1/health`, { signal });
          if (!health.ok) {
            throw new Error(`eve health answered ${health.status}`);
          }
        },
        { signal },
      );
      resources.move();
      return Object.assign(started, {
        origin,
        port: Number(new URL(origin).port),
      });
    }
  }

  /** `eve start` on `port`: for a boot that must fail (`.run()`), or a restart on a known port. */
  command(port: number, env: NodeJS.ProcessEnv): Command {
    return eveCommand(
      this.#eve,
      this.path,
      ['start', '--host', '127.0.0.1', '--port', String(port)],
      env,
    );
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.#directory[Symbol.asyncDispose]();
  }
}

/** The `eve` CLI in an app's directory, named for its subcommand in each error. */
function eveCommand(
  eve: string,
  cwd: string,
  args: readonly [string, ...string[]],
  env: NodeJS.ProcessEnv,
) {
  return new Command(process.execPath, [eve, ...args], {
    env,
    clock: globalThis,
    cwd,
    name: `eve ${args[0]}`,
  });
}

/** The origin of the `Listening on` line that made the process ready. */
async function listeningOrigin(started: Process<'pipe', 'pipe', 'pipe'>) {
  for await (const line of started.lines()) {
    const url = listening.exec(line)?.[1];
    if (url !== undefined) return new URL(url).origin;
  }
  throw new Error('eve start ended its stdout before its Listening on line');
}
