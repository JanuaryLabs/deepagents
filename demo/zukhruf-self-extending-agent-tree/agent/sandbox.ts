import { defineSandbox } from 'eve/sandbox';

import { DeepagentsSandbox } from '@deepagents/eve/sandbox';

import { profiles } from './lib/team.ts';

/** Each session in its own container of the root's Docker environment, stopped after a minute idle. */
export const environment = DeepagentsSandbox.environment({
  environments: profiles.environments,
  idleTimeoutMs: 60_000,
});

export default defineSandbox(profiles.sandbox(environment));
