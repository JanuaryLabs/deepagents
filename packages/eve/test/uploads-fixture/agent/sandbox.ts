import { defineSandbox } from 'eve/sandbox';

import { DeepagentsSandbox } from '@deepagents/eve/sandbox';

import { docker } from './lib/environment.ts';

const idle = process.env.TEST_SANDBOX_IDLE_MS;

export const environment = DeepagentsSandbox.environment({
  environment: docker,
  ...(idle === undefined ? {} : { idleTimeoutMs: Number(idle) }),
});

export default defineSandbox(() => environment.open());
