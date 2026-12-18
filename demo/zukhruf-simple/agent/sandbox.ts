import { defineSandbox } from 'eve/sandbox';

import { DeepagentsSandbox } from '@deepagents/eve/sandbox';

import { docker } from './lib/environment.ts';

/** Each session in its own Docker container, stopped after a minute idle. */
export const environment = DeepagentsSandbox.environment({
  environment: docker,
  idleTimeoutMs: 60_000,
});

export default defineSandbox(() => environment.open());
