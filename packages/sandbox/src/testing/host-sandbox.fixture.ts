import {
  HostSandboxNotAvailableError,
  type HostSandboxer,
  createHostSandbox,
} from '@deepagents/sandbox/host';

/**
 * Why this host cannot run `sandbox`, or `undefined` when it can. Only a
 * command that runs proves it: MXC's own platform check reports hosts that
 * refuse every command (default Docker security, Ubuntu 24.04's AppArmor
 * restriction) as supported. Any other error fails the test.
 */
export async function hostSandboxUnavailable(
  sandbox: HostSandboxer,
): Promise<string | undefined> {
  try {
    await (await createHostSandbox({ sandbox })).dispose();
    return undefined;
  } catch (error) {
    if (error instanceof HostSandboxNotAvailableError) return error.message;
    throw error;
  }
}
