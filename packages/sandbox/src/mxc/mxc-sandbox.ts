import type { ContainerRequest, MxcProcess } from '@microsoft/mxc-sdk/v1';
import { resolve } from 'node:path';

import { realTarget, within } from '../host/host-paths.ts';
import { HostSandboxNotAvailableError } from '../host/host-sandbox-errors.ts';
import type {
  HostCommand,
  HostProcess,
  HostSandboxer,
} from '../host/host-sandbox.ts';
import { shellQuote } from '../shell-quote.ts';
import type { SandboxContext } from '../types.ts';

type MxcSdk = typeof import('@microsoft/mxc-sdk/v1');

/**
 * MXC's request for everything the host sandbox does not own: further paths
 * the commands may read, write or never reach, network egress and ingress,
 * the environment, the UI and the containment backend. The network stays
 * denied unless it allows it. The sandbox sets the command, the working
 * directory, the timeout and the container name, and adds its folder and
 * temporary folder to `filesystem.readwritePaths`.
 */
export type MxcPolicy = Omit<
  ContainerRequest,
  'command' | 'workingDirectory' | 'timeoutMs' | 'containerName'
>;

/**
 * Confines each command of a host sandbox with Microsoft's MXC: a new
 * process that the operating system confines (Seatbelt on macOS, bubblewrap
 * on Linux). `policy` gives the {@link MxcPolicy} of each sandbox, with the
 * chat it opens, or `undefined` for a one-off.
 *
 * Requires the optional peer dependency `@microsoft/mxc-sdk`.
 *
 * @example
 * ```typescript
 * const environment = new HostSandboxEnvironment({
 *   namespace: 'my-app',
 *   root: '/srv/chats',
 *   sandbox: mxc(() => ({ network: { egress: { default: 'allow' } } })),
 * });
 * ```
 */
export function mxc(
  policy?: (chat: SandboxContext | undefined) => MxcPolicy,
): HostSandboxer {
  return {
    name: 'mxc',
    requirements: MXC_REQUIREMENTS,
    prepare: async ({ folder, temporary, context }) => {
      const sdk = await importMxc();
      const chatPolicy = policy?.(context);
      const real = (paths: readonly string[] | undefined) =>
        Promise.all((paths ?? []).map((path) => realTarget(resolve(path))));
      const [writable, readonly, denied] = await Promise.all([
        real(chatPolicy?.filesystem?.readwritePaths),
        real(chatPolicy?.filesystem?.readonlyPaths),
        real(chatPolicy?.filesystem?.deniedPaths),
      ]);
      const reaches = (roots: readonly string[]) => (path: string) =>
        !denied.some((root) => within(path, root)) &&
        roots.some((root) => within(path, root));
      return {
        description: `Commands run under Bash on this host, each in a new process that MXC confines to the folder ${folder}, where they start; the network is denied unless the sandbox's policy allows it.`,
        canRead: reaches([folder, temporary, ...writable, ...readonly]),
        canWrite: reaches([folder, temporary, ...writable]),
        spawn: async (command) =>
          hostProcess(
            await sdk.spawn(request(command, folder, temporary, chatPolicy)),
          ),
        // MXC holds nothing between commands.
        release: async () => {},
      };
    },
  };
}

const MXC_REQUIREMENTS =
  'the package @microsoft/mxc-sdk with Node 24 or later, and on Linux bubblewrap with unprivileged user namespaces (refused by default Docker security and by Ubuntu 24.04 without an AppArmor profile that allows them)';

async function importMxc(): Promise<MxcSdk> {
  try {
    return await import('@microsoft/mxc-sdk/v1');
  } catch (error) {
    throw new HostSandboxNotAvailableError(
      { name: 'mxc', requirements: MXC_REQUIREMENTS },
      'the package @microsoft/mxc-sdk/v1 does not load',
      { cause: error },
    );
  }
}

function request(
  { command, cwd, baseEnv, env, timeoutMs }: HostCommand,
  folder: string,
  temporary: string,
  policy: MxcPolicy | undefined,
): ContainerRequest {
  return {
    ...policy,
    command: `bash -c ${shellQuote(command)}`,
    workingDirectory: cwd,
    timeoutMs,
    filesystem: {
      ...policy?.filesystem,
      readwritePaths: [
        folder,
        temporary,
        ...(policy?.filesystem?.readwritePaths ?? []),
      ],
    },
    environment: { ...baseEnv, ...policy?.environment, ...env },
    inheritDefaultEnvironment: policy?.inheritDefaultEnvironment ?? true,
  };
}

function hostProcess(child: MxcProcess): HostProcess {
  // MXC drains any stream not taken before wait(), so every stream is taken first.
  const stdin = child.standardInput;
  const stdout = child.standardOutput;
  const stderr = child.standardError;
  return {
    ...(child.id > 0 ? { pid: child.id } : {}),
    stdin,
    stdout,
    stderr,
    wait: () => child.wait(),
    kill: () => child.kill(),
    release: () => child.dispose(),
  };
}
