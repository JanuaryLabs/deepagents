import { MxcNotAvailableError, createMxcSandbox } from '@deepagents/context';

/**
 * Why this host cannot run MXC, or `undefined` when it can. Only a command
 * that runs proves it: MXC's own platform check reports hosts that refuse
 * every command (default Docker security, Ubuntu 24.04's AppArmor
 * restriction) as supported. Any other error fails the test.
 */
export async function mxcUnavailable(): Promise<string | undefined> {
  try {
    await (await createMxcSandbox()).dispose();
    return undefined;
  } catch (error) {
    if (error instanceof MxcNotAvailableError) return error.message;
    throw error;
  }
}
