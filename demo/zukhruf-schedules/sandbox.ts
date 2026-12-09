import { defineSandbox } from '@deepagents/agent';
import { VirtualSandboxEnvironment } from '@deepagents/sandbox/virtual';

export default defineSandbox(
  new VirtualSandboxEnvironment({ javascript: true }),
  {
    extraInstructions: 'Run JavaScript with js-exec. There is no node command.',
  },
);
