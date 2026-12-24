import { defineSandbox } from 'eve/sandbox';
import { randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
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
  // Each run leaves its id in the sandbox and in the test's log on the host.
  prepare: async (sandbox) => {
    const run = randomUUID();
    await appendFile(env.TEST_PREPARE_LOG ?? '', `${run}\n`);
    const { exitCode, stderr } = await sandbox.run({
      command: `echo ${run} >> /tmp/prepared`,
    });
    if (exitCode !== 0) throw new Error(stderr);
  },
});

export default defineSandbox(() => environment.open());
