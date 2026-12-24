import { tool } from 'ai';
import { z } from 'zod';

import { agent, chat, structuredOutput } from '@deepagents/context';
import {
  type AgentSandbox,
  type BashToolkit,
  type BashToolkitTools,
  type ChatSandbox,
  type StoppableSandboxEnvironment,
  createBashTool,
} from '@deepagents/sandbox';
import { VirtualSandboxEnvironment } from '@deepagents/sandbox/virtual';

/** Reads a value: this file is only type-checked, so each read is a claim about its type. */
declare function read(value: unknown): void;

export async function verifySandboxToolsContract(toolkit: BashToolkit) {
  const bashOnly = { tools: { bash: toolkit.bash }, sandbox: toolkit.sandbox };

  const bashAgent = agent({ name: 'bash-only', sandbox: bashOnly });
  await chat(bashAgent);
  read(bashAgent.tools.bash);
  // @ts-expect-error A bash-only sandbox gives the model no readFile tool.
  read(bashAgent.tools.readFile);
  agent({
    name: 'bash-only-choice',
    sandbox: bashOnly,
    // @ts-expect-error The model cannot be made to call a tool it does not have.
    toolChoice: { type: 'tool', toolName: 'writeFile' },
  });
  structuredOutput({ schema: z.object({}), sandbox: bashOnly });

  const toolkitAgent = agent({ name: 'toolkit', sandbox: toolkit });
  read(toolkitAgent.tools.readFile);
  read(toolkitAgent.tools.writeFile);
  agent({
    name: 'toolkit-choice',
    sandbox: toolkit,
    toolChoice: { type: 'tool', toolName: 'writeFile' },
  });

  const lookup = tool({
    inputSchema: z.object({}),
    execute: async () => 'found',
  });
  agent({
    name: 'host-tool-choice',
    sandbox: bashOnly,
    tools: { lookup },
    toolChoice: { type: 'tool', toolName: 'lookup' },
  });

  // @ts-expect-error A file tool caller needs readFile and writeFile.
  const withFileTools: AgentSandbox<BashToolkitTools> = bashOnly;
  // @ts-expect-error createBashTool's result always carries both file tools.
  const asToolkit: BashToolkit = { ...bashOnly, bash: toolkit.bash };
  read(withFileTools);
  read(asToolkit);

  const noBash = { tools: {}, sandbox: toolkit.sandbox };
  // @ts-expect-error Every agent sandbox shows the model bash.
  agent({ name: 'no-bash', sandbox: noBash });
}

export async function verifyToolkitKeepsChatHandle(handle: ChatSandbox) {
  const toolkit = await createBashTool({ sandbox: handle });
  await toolkit.sandbox.resume();
  await toolkit.sandbox.close();
  const shown: AgentSandbox<BashToolkitTools, ChatSandbox> = toolkit;
  read(shown);

  // @ts-expect-error A virtual sandbox has no compute to stop.
  const stoppable: StoppableSandboxEnvironment =
    new VirtualSandboxEnvironment();
  read(stoppable);
}
