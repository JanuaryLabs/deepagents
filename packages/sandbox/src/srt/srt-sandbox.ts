import type {
  FilesystemConfig,
  FilesystemPathEntry,
  SandboxRuntimeConfig,
} from '@anthropic-ai/sandbox-runtime';
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, homedir } from 'node:os';
import { dirname, join, matchesGlob, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { quote } from 'shlex';

import { errorCode, realTarget, within } from '../host/host-paths.ts';
import {
  HostSandboxError,
  HostSandboxNotAvailableError,
} from '../host/host-sandbox-errors.ts';
import type {
  HostCommand,
  HostProcess,
  HostSandboxer,
} from '../host/host-sandbox.ts';
import type { SandboxContext } from '../types.ts';

type SandboxManager =
  (typeof import('@anthropic-ai/sandbox-runtime'))['SandboxManager'];

/**
 * SRT's configuration of each command for everything the host sandbox does
 * not own: further paths the commands may read or write or never reach, the
 * credentials they must not see, and SRT's own switches. `allowedDomains`
 * are the domains the commands may reach, in SRT's `network.allowedDomains`
 * syntax; every other domain is denied. `filesystem.denyRead` defaults to the
 * user's home, `os.homedir()`; a policy replaces it with its own list. The
 * sandbox always denies the directory that holds the other chats' folders,
 * and adds its folder and temporary folder to `filesystem.allowRead` and
 * `filesystem.allowWrite`.
 */
export type SrtPolicy = Omit<
  Partial<SandboxRuntimeConfig>,
  'network' | 'filesystem'
> & {
  filesystem?: Partial<FilesystemConfig>;
  allowedDomains?: string[];
};

/**
 * Confines each command of a host sandbox with Anthropic's sandbox runtime
 * (SRT): a new process that the operating system confines (Seatbelt on
 * macOS, bubblewrap on Linux), whose network goes through SRT's proxy.
 * Commands read the host except the user's home and the other chats'
 * folders, write only in their folder and its temporary folder, and reach no
 * domain unless `policy` allows it. `policy` gives the {@link SrtPolicy} of
 * each sandbox, with the chat it opens, or `undefined` for a one-off.
 *
 * SRT holds one configuration for the whole process, so the first open
 * `srt()` sandbox initializes it and the last one to close resets it, and
 * every sandbox refuses to run a command once another part of the process
 * has configured SRT differently.
 *
 * Requires the optional peer dependency `@anthropic-ai/sandbox-runtime`.
 *
 * @example
 * ```typescript
 * const environment = new HostSandboxEnvironment({
 *   namespace: 'my-app',
 *   root: '/srv/chats',
 *   sandbox: srt(() => ({ allowedDomains: ['registry.npmjs.org'] })),
 * });
 * ```
 */
export function srt(
  policy?: (chat: SandboxContext | undefined) => SrtPolicy,
): HostSandboxer {
  return {
    name: SRT.name,
    requirements: SRT.requirements,
    prepare: async ({ folder, temporary, root, context }) => {
      const manager = await acquireRuntime();
      await using onFailure = new AsyncDisposableStack();
      onFailure.defer(() => releaseRuntime(manager));
      const { allowedDomains, filesystem, ...rest } = policy?.(context) ?? {};
      const customConfig: Partial<SandboxRuntimeConfig> = {
        ...rest,
        filesystem: {
          ...filesystem,
          denyRead: [root, ...(filesystem?.denyRead ?? [homedir()])],
          allowRead: [folder, temporary, ...(filesystem?.allowRead ?? [])],
          allowWrite: [folder, temporary, ...(filesystem?.allowWrite ?? [])],
          denyWrite: filesystem?.denyWrite ?? [],
        },
      };
      const paths = await confinedPaths(customConfig);
      const owned = onFailure.move();
      return {
        description: description(folder, filesystem, allowedDomains),
        ...paths,
        spawn: (command) =>
          spawnConfined(manager, command, customConfig, allowedDomains),
        release: () => owned.disposeAsync(),
      };
    },
  };
}

const SRT = {
  name: 'srt',
  requirements:
    'the package @anthropic-ai/sandbox-runtime with Node 22.12 or later, and on Linux bubblewrap with unprivileged user namespaces (refused by default Docker security), socat and ripgrep',
};

/**
 * SRT's own process-wide configuration: no domain and no path beyond what
 * each command's configuration gives. Its proxy runs because
 * `allowedDomains` is set, so a command reaches only the domains registered
 * for it.
 */
const BASE_CONFIG: SandboxRuntimeConfig = {
  network: { allowedDomains: [], deniedDomains: [] },
  filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
};

/**
 * SRT's process-wide state lives while an `srt()` sandbox is open: the first
 * initializes it and the last resets it, since on Linux SRT's socat bridges
 * keep the process alive until a reset (SRT unrefs its proxy, not them). The
 * steps run one after another, so an initialize never overlaps a reset.
 */
const runtime = { open: 0, steps: Promise.resolve() };

function inTurn<T>(step: () => Promise<T>): Promise<T> {
  const result = runtime.steps.then(step);
  runtime.steps = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function acquireRuntime(): Promise<SandboxManager> {
  return inTurn(async () => {
    const manager = await loadSandboxManager();
    if (runtime.open === 0) await initialize(manager);
    runtime.open += 1;
    return manager;
  });
}

function releaseRuntime(manager: SandboxManager): Promise<void> {
  return inTurn(async () => {
    runtime.open -= 1;
    if (runtime.open === 0) await manager.reset();
  });
}

async function loadSandboxManager(): Promise<SandboxManager> {
  try {
    return (await import('@anthropic-ai/sandbox-runtime')).SandboxManager;
  } catch (error) {
    throw new HostSandboxNotAvailableError(
      SRT,
      'the package @anthropic-ai/sandbox-runtime does not load',
      { cause: error },
    );
  }
}

async function initialize(manager: SandboxManager): Promise<void> {
  try {
    await manager.initialize(structuredClone(BASE_CONFIG));
  } catch (error) {
    // A failed initialize can leave its proxy or bridges running.
    await manager.reset();
    throw new HostSandboxNotAvailableError(
      SRT,
      Error.isError(error) ? error.message : String(error),
      { cause: error },
    );
  }
  assertBaseConfig(manager);
}

/**
 * An `initialize` after the first returns without applying its
 * configuration, and a `reset` drops it, after which a wrapped command has
 * no network restriction at all: so the live configuration is checked
 * before each command, not only once.
 */
function assertBaseConfig(manager: SandboxManager): void {
  const config = manager.getConfig();
  // SRT stores the request filter back on the network config, undefined when there is none.
  const { filterRequest, ...network } = config?.network ?? {};
  if (
    filterRequest !== undefined ||
    !isDeepStrictEqual({ ...config, network }, BASE_CONFIG)
  ) {
    throw new HostSandboxError(
      "Another part of this process configured SRT's SandboxManager, which holds one configuration per process, so the srt sandbox refuses to run a command under a configuration it did not set.",
    );
  }
}

async function spawnConfined(
  manager: SandboxManager,
  { command, cwd, baseEnv, env, timeoutMs }: HostCommand,
  customConfig: Partial<SandboxRuntimeConfig>,
  allowedDomains: string[] | undefined,
): Promise<HostProcess> {
  assertBaseConfig(manager);
  const variables = { ...baseEnv, ...env };
  // The proxy reads the id from what the command presents, so it must be unguessable (SRT asks for 128 bits).
  const commandId = randomBytes(16).toString('base64url');
  const { argv } = await manager.wrapWithSandboxArgv(
    // SRT sets TMPDIR to one folder for the whole process (CLAUDE_CODE_TMPDIR, else /tmp/claude) after the variables a command is spawned with, so the sandbox's own is set inside.
    `export TMPDIR=${quote(variables.TMPDIR)}; ${command}`,
    '/bin/bash',
    customConfig,
    undefined,
    cwd,
    { commandId, commandText: command },
  );
  const release = () => {
    manager.unregisterCommandNetworkLists(commandId);
    manager.cleanupAfterCommand();
  };
  try {
    if (allowedDomains) {
      manager.registerCommandNetworkLists(commandId, { allowedDomains });
    }
    const [shell, ...args] = argv;
    // SRT hands back this process's whole environment; a command gets only its own, as under MXC.
    const child = spawn(shell, args, {
      cwd,
      env: { PATH: process.env['PATH'], ...variables },
      detached: true,
      stdio: 'pipe',
    });
    return hostProcess(child, timeoutMs, release);
  } catch (error) {
    release();
    throw error;
  }
}

function hostProcess(
  child: ChildProcess,
  timeoutMs: number | undefined,
  release: () => void,
): HostProcess {
  let timedOut = false;
  const killTree = () => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      // No process is left to signal: macOS says EPERM while the group holds only zombies that launchd has yet to reap, ESRCH once it holds none.
      const code = errorCode(error);
      if (code !== 'ESRCH' && code !== 'EPERM') throw error;
    }
  };
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          killTree();
        }, timeoutMs);
  const exited = new Promise<{ exitCode: number; timedOut: boolean }>(
    (resolve, reject) => {
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        // A command's processes end with it, as under MXC, so none keeps its outputs open.
        killTree();
        resolve({
          exitCode: code ?? 128 + (signal ? constants.signals[signal] : 0),
          timedOut,
        });
      });
    },
  );
  return {
    ...(child.pid === undefined ? {} : { pid: child.pid }),
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    wait: () => exited,
    kill: killTree,
    release,
  };
}

function description(
  folder: string,
  filesystem: Partial<FilesystemConfig> | undefined,
  allowedDomains: string[] | undefined,
): string {
  const writes =
    filesystem?.allowWrite?.length !== undefined &&
    filesystem.allowWrite.length !== 0
      ? 'there, in their temporary folder and in the paths the sandbox policy adds'
      : 'only there and in their temporary folder';
  const reads =
    filesystem?.denyRead === undefined
      ? `the rest of this host except the user's home ${homedir()} and the other chats' folders`
      : "the rest of this host except the other chats' folders and the paths the sandbox policy denies";
  const network =
    allowedDomains?.length !== undefined && allowedDomains.length !== 0
      ? `only ${allowedDomains.join(', ')}`
      : 'no domain';
  // macOS's /usr/bin/mktemp prefers the user's temporary folder over TMPDIR, and SRT refuses writes there.
  const mktemp =
    process.platform === 'darwin'
      ? ' Give mktemp a template in $TMPDIR, as in mktemp "$TMPDIR/tmp.XXXXXX".'
      : '';
  return `Commands run under Bash on this host, each in a new process that SRT (Anthropic's sandbox runtime) confines: they start in the folder ${folder}, write ${writes}, and read ${reads}; the network reaches ${network}.${mktemp}`;
}

/** SRT reads an entry with any of these characters as a pattern. */
const GLOB = /[*?[\]]/;

/**
 * The writes SRT refuses inside every allowed path, its "mandatory deny
 * paths" (sandbox-runtime README, Mandatory Deny Paths).
 */
const PROTECTED_NAMES = new Set([
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.profile',
  '.gitconfig',
  '.gitmodules',
  '.ripgreprc',
  '.mcp.json',
]);
const PROTECTED_SEGMENTS = [
  ['.vscode'],
  ['.idea'],
  ['.claude', 'commands'],
  ['.claude', 'agents'],
  ['.git', 'hooks'],
  ['.git', 'config'],
];

interface PathRule {
  /** The real path the entry names; for a pattern, with its literal head resolved. */
  readonly path: string;
  readonly pattern: boolean;
}

/**
 * The paths a file call may read and write: a part of what SRT gives a
 * command, never more. SRT exports no matcher of its own, so every deny
 * pattern denies the paths it or any of their parents match, an allow
 * pattern allows nothing, a deny is lifted only by an allow beneath it, and
 * SRT's mandatory write denies hold at any depth.
 */
async function confinedPaths(config: Partial<SandboxRuntimeConfig>) {
  const credentialFiles = (config.credentials?.files ?? []).map(
    (file) => file.path,
  );
  const [readDenies, readAllows, writeAllows, writeDenies] = await Promise.all([
    pathRules([...(config.filesystem?.denyRead ?? []), ...credentialFiles]),
    pathRules(config.filesystem?.allowRead),
    pathRules(config.filesystem?.allowWrite),
    pathRules(config.filesystem?.denyWrite),
  ]);
  const allowRoots = (rules: PathRule[]) =>
    rules.filter((rule) => !rule.pattern).map((rule) => rule.path);
  const readRoots = allowRoots(readAllows);
  const writeRoots = allowRoots(writeAllows);
  const canRead = (path: string) =>
    readDenies
      .filter((deny) => covers(deny, path))
      .every(
        (deny) =>
          !deny.pattern &&
          readRoots.some(
            (root) =>
              root !== deny.path &&
              within(root, deny.path) &&
              within(path, root),
          ),
      );
  return {
    canRead,
    canWrite: (path: string) => {
      const roots = writeRoots.filter((root) => within(path, root));
      return (
        canRead(path) &&
        roots.length > 0 &&
        roots.every((root) => !isProtected(relative(root, path))) &&
        !writeDenies.some((deny) => covers(deny, path))
      );
    },
  };
}

async function pathRules(
  entries: readonly FilesystemPathEntry[] | undefined,
): Promise<PathRule[]> {
  return Promise.all(
    (entries ?? []).map(async (entry) => {
      const spelled = typeof entry === 'string' ? entry : entry.path;
      const absolute = resolve(
        spelled === '~' || spelled.startsWith('~/')
          ? homedir() + spelled.slice(1)
          : spelled,
      );
      // SRT reads a `{ path, literal: true }` entry as the path it names, never as a pattern.
      if (typeof entry !== 'string' || !GLOB.test(spelled)) {
        return { path: await realTarget(absolute), pattern: false };
      }
      const parts = absolute.split(sep);
      const head = parts.findIndex((part) => GLOB.test(part));
      return {
        path: join(
          await realTarget(parts.slice(0, head).join(sep) || sep),
          ...parts.slice(head),
        ),
        pattern: true,
      };
    }),
  );
}

/** A pattern also names the path it spells, as SRT reads it for a deny. */
function covers(rule: PathRule, path: string): boolean {
  if (within(path, rule.path)) return true;
  if (!rule.pattern) return false;
  for (let at = path; ; at = dirname(at)) {
    if (matchesGlob(at, rule.path)) return true;
    if (dirname(at) === at) return false;
  }
}

function isProtected(relativePath: string): boolean {
  const segments = relativePath.split(sep);
  return (
    PROTECTED_NAMES.has(segments.at(-1) ?? '') ||
    PROTECTED_SEGMENTS.some((names) =>
      segments.some((_, start) =>
        names.every((name, offset) => segments[start + offset] === name),
      ),
    )
  );
}
