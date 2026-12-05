import { defineSandbox } from '@deepagents/agent';
import { VirtualSandboxEnvironment } from '@deepagents/context';

export default defineSandbox(
  new VirtualSandboxEnvironment({ javascript: true }),
  {
    extraInstructions: 'Run JavaScript with js-exec. There is no node command.',
  },
);
