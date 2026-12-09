import { defineSandbox } from '@deepagents/agent';
import { VirtualSandboxEnvironment } from '@deepagents/sandbox/virtual';

export default defineSandbox(new VirtualSandboxEnvironment());
