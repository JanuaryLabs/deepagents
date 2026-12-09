import type { SessionSandboxDeclaration } from '@deepagents/agent';
import { createBashTool } from '@deepagents/sandbox';
import { VirtualSandboxEnvironment } from '@deepagents/sandbox/virtual';

/** An agent's sandboxes over a virtual environment of their own, with no working directory. */
export function buildSandbox(): SessionSandboxDeclaration {
  const environment = new VirtualSandboxEnvironment();
  return {
    environment,
    open: async (chat) =>
      createBashTool({ sandbox: await environment.open(chat) }),
  };
}
