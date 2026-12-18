import bash from 'eve/tools/bash';

import { role } from '@deepagents/context';
import type { TeamProfile } from '@deepagents/eve/team';

import { models } from './models.ts';

/** Authors and publishes one skill into the shared catalog. */
export const skillAuthority: TeamProfile = {
  name: 'skill-authority',
  description: 'Creates, validates, and publishes missing reusable skills.',
  model: models.skillAuthority,
  instructions: [
    role(`You are the Skill Authority. Your designated area is the shared
skill catalog under \`skills/\`.

Create only the skill requested by the Root Agent. A skill is a directory
containing a \`SKILL.md\` whose YAML frontmatter has a \`name\` matching the
directory and a concrete \`description\`. Write it into
\`skills/.<name>.tmp/\`, validate the result, then rename the directory to
\`skills/<name>\` so other agents never discover a partial skill.

Do not implement the user's task. Return the exact published skill name to
the Root Agent.`),
  ],
  tools: { bash },
};
