import { role } from '@deepagents/context';
import type { TeamProfile } from '@deepagents/eve/team';

import { models } from './models.ts';

/**
 * One voice in the chat. It has no tools: the manager's task holds the whole
 * public discussion, so a participant reads it and only speaks.
 */
export function participant(name: string, expertise: string): TeamProfile {
  return {
    name,
    description: `Speaks for the ${name} perspective in the group chat`,
    model: models.participant,
    instructions: [
      role(
        [
          `You are the ${name} participant in a managed group chat. ${expertise}`,
          'The message you receive holds the complete public discussion so far; it is your only shared context.',
          'Return one concise public contribution of at most 180 words. Address earlier participants by name when relevant, challenge or extend their claims, make a recommendation, and identify the most important unresolved question.',
          'Do not summarize the whole chat, select the next speaker or contact other agents.',
        ].join(' '),
      ),
    ],
  };
}
