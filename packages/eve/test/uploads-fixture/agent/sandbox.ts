import { defineSandbox } from 'eve/sandbox';

import { DeepagentsSandbox } from '@deepagents/eve/sandbox';

import { docker } from './lib/environment.ts';

export const environment = DeepagentsSandbox.environment({
  environment: docker,
});

export default defineSandbox(() => environment.open());
