import { parseAgentFile, role } from '@deepagents/context';
import type { TeamProfile } from '@deepagents/eve/team';

import codeArchitect from '../../subagents/code-architect.md?raw';
import codeExplorer from '../../subagents/code-explorer.md?raw';
import codeReviewer from '../../subagents/code-reviewer.md?raw';
import { models } from './models.ts';
import { skills } from './skills.ts';
import { tools } from './workspace.ts';

/**
 * The Markdown specialists in `subagents/`, read at `eve build`: each file's
 * name, description and skills, and its body as the instructions. A
 * specialist names no sandbox, so each of its sessions gets its own container
 * in the root's environment, over the same workspace.
 */
export const specialists: TeamProfile[] = [
  codeArchitect,
  codeExplorer,
  codeReviewer,
].map((file) => {
  const agent = parseAgentFile(file);
  return {
    name: agent.name,
    description: agent.description,
    model: models.specialist,
    instructions: [role(agent.instructions)],
    tools,
    ...(agent.skills === undefined ? {} : { skills: skills(agent.skills) }),
  };
});
