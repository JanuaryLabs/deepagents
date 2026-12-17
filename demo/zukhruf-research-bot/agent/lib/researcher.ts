import { webSearch } from 'eve/tools/web_search';

import { role } from '@deepagents/context';
import type { TeamProfile } from '@deepagents/eve/team';

import { models } from './models.ts';

/**
 * eve 1.16.0 runs a `webSearch()` definition returned by a dynamic tool map,
 * and offers it with the definition's `description` and the vendor's own
 * input schema, but its `DynamicToolSet` type admits only entries with a
 * `description` and an `inputSchema`, so this one carries both.
 */
const hostedWebSearch = {
  ...webSearch({ provider: 'native' }),
  description:
    'Search the web for real-time information on the assigned angle.',
  inputSchema: { type: 'object' },
};

/** Researches one angle with the model vendor's hosted web search and mails its findings to `/root`. */
export const researcher: TeamProfile = {
  name: 'researcher',
  description: 'Researches one angle on the web and sends sourced findings',
  model: models.researcher,
  instructions: [
    role(
      [
        'You are a focused web researcher running in an independent conversation.',
        'Use `web_search` to investigate the assigned angle. Capture the important facts, disagreements, dates, and concrete source URLs succinctly.',
        'Before finishing, call `send_message` with target `/root` and a concise markdown summary of your sourced findings.',
        'Then return the same useful findings as your final answer to your parent planner.',
        'Do not ask follow-up questions or discuss the delegation machinery.',
      ].join(' '),
    ),
  ],
  tools: { web_search: hostedWebSearch },
};
