import { defineSandbox } from '@deepagents/agent';
import { MicrosandboxSandboxEnvironment } from '@deepagents/sandbox/microsandbox';

export default defineSandbox(
  new MicrosandboxSandboxEnvironment({
    namespace: 'zukhruf-simple',
    image: 'node:lts',
  }),
  {
    idleTimeoutMs: 60_000,
    uploadDirectory: {
      source: import.meta.dirname,
      include: 'skills/**/*',
    },
  },
);
