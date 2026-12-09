import { defineSandbox } from '@deepagents/agent';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

export default defineSandbox(
  new DockerSandboxEnvironment({ namespace: 'zukhruf-durable-turns' }),
  { idleTimeoutMs: 60_000 },
);
