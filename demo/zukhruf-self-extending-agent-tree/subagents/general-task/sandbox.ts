import { join } from 'node:path';

import { defineSandbox } from '@deepagents/agent';
import { MicrosandboxSandboxEnvironment } from '@deepagents/sandbox/microsandbox';

export default defineSandbox(
  new MicrosandboxSandboxEnvironment({
    namespace: 'zukhruf-self-extending-agent-tree',
    image: 'node:lts',
    workdir: '/agent',
    volumes: () => [
      {
        type: 'bind',
        hostPath: join(import.meta.dirname, '..', '..', 'workspace'),
        containerPath: '/agent/workspace',
        readOnly: false,
      },
      {
        type: 'bind',
        hostPath: join(import.meta.dirname, '..', '..', 'skills'),
        containerPath: '/agent/skills',
        readOnly: false,
      },
    ],
  }),
  { workingDirectory: '/agent', idleTimeoutMs: 30_000 },
);
