import { defineSkill } from 'eve/skills';
import bash from 'eve/tools/bash';

import { role } from '@deepagents/context';
import type { TeamProfile } from '@deepagents/eve/team';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

import { models } from './models.ts';

/**
 * Completes one standalone task in its own conversation and sandbox. Its
 * `explain-fifo` skill is its own: eve 1.16.0 gives every profile the agent's
 * skill files, so a skill only one profile has is a profile skill.
 */
export const specialist: TeamProfile = {
  name: 'specialist',
  description: 'Completes one standalone analysis or writing task',
  model: models.specialist,
  instructions: [
    role(
      [
        'You are a focused analysis and writing specialist.',
        'Complete the standalone task sent by the parent agent.',
        'Return only the useful result; do not discuss delegation or ask follow-up questions.',
      ].join(' '),
    ),
  ],
  tools: { bash },
  skills: {
    'explain-fifo': defineSkill({
      description: 'Explain strict FIFO queue behavior with concrete examples.',
      content: [
        '# Explain strict FIFO',
        '',
        'Explain that work sharing the same queue key starts in arrival order and never',
        'overlaps. Contrast that with work using different keys, which may run',
        'concurrently. Include a short timeline when it makes the ordering clearer.',
      ].join('\n'),
    }),
  },
  sandbox: new DockerSandboxEnvironment({
    namespace: 'zukhruf-durable-turns-specialist',
  }),
};
