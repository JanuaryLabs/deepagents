import { z } from 'zod';

import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

const env = process.env;
const labels = z.record(z.string(), z.string());

/** The Docker environment the sessions' sandboxes and the uploads share: the same namespace names the same containers. */
export const docker = new DockerSandboxEnvironment({
  namespace: env.TEST_SANDBOX_NAMESPACE ?? '',
  // The test run's labels, so the testbed's reaper removes what a killed run leaves.
  container: {
    Labels: labels.parse(JSON.parse(env.TEST_SANDBOX_LABELS ?? '{}')),
  },
});
