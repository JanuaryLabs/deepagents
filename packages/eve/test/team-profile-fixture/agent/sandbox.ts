import { defineSandbox } from 'eve/sandbox';

import { DeepagentsSandbox } from '@deepagents/eve/sandbox';

import { profiles } from './lib/team.ts';

export const environment = DeepagentsSandbox.environment({
  environments: profiles.environments,
});

export default defineSandbox(profiles.sandbox(environment));
