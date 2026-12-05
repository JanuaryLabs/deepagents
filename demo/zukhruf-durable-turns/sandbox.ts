import { defineSandbox } from '@deepagents/agent';
import { DockerSandboxEnvironment } from '@deepagents/context';

export default defineSandbox(
  new DockerSandboxEnvironment({ namespace: 'zukhruf-durable-turns' }),
  { idleTimeoutMs: 60_000 },
);
