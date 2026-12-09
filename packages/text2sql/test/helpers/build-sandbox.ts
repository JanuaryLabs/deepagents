import { InMemoryFs } from 'just-bash';

import { type AgentSandbox, createBashTool } from '@deepagents/sandbox';
import { createVirtualSandbox } from '@deepagents/sandbox/virtual';

export async function buildSandbox(): Promise<AgentSandbox> {
  return createBashTool({
    sandbox: await createVirtualSandbox({ fs: new InMemoryFs() }),
  });
}
