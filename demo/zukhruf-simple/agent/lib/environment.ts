import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

/** The Docker environment the sessions' sandboxes and the uploads share: one namespace names the same containers. */
export const docker = new DockerSandboxEnvironment({
  namespace: 'zukhruf-simple',
});
