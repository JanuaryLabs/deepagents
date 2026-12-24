import { defineSandbox } from 'eve/sandbox';
import { z } from 'zod';

import { DeepagentsSandbox } from '@deepagents/eve/sandbox';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

const env = process.env;
const labels = z.record(z.string(), z.string());

export const environment = DeepagentsSandbox.environment({
  environment: new DockerSandboxEnvironment({
    namespace: env.TEST_SANDBOX_NAMESPACE ?? '',
    // The test run's labels, so the testbed's reaper removes what a killed run leaves.
    container: {
      Labels: labels.parse(JSON.parse(env.TEST_SANDBOX_LABELS ?? '{}')),
    },
  }),
  idleTimeoutMs: Number(env.TEST_SANDBOX_IDLE_MS),
});

export default defineSandbox(() => environment.open());
