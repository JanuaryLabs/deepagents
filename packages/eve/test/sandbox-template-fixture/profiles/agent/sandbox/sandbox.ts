import { defineSandbox } from 'eve/sandbox';
import { z } from 'zod';

import { DeepagentsSandbox } from '@deepagents/eve/sandbox';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

const env = process.env;
const labels = z.record(z.string(), z.string());

/** A profile's environment, in its own namespace on the same base image. */
function docker(profile: string) {
  return new DockerSandboxEnvironment({
    namespace: `${env.TEST_SANDBOX_NAMESPACE ?? ''}-${profile}`,
    // The test run's labels, so the testbed's reaper removes what a killed run leaves.
    container: {
      Labels: labels.parse(JSON.parse(env.TEST_SANDBOX_LABELS ?? '{}')),
    },
  });
}

export const environment = DeepagentsSandbox.environment({
  environments: { root: docker('root'), worker: docker('worker') },
});

export default defineSandbox(() => environment.open({ profile: 'worker' }));
