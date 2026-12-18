import { role } from '@deepagents/context';
import type { TeamProfile } from '@deepagents/eve/team';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

import { models } from './models.ts';

const env = process.env;

/**
 * Orchestrates: it reads the skill catalog in its prompt, commissions a
 * missing skill from the Skill Authority and hands the task to a General
 * Task child. It has no tools of its own, so it cannot do the task itself.
 * Its environment is every profile's: each session gets its own container,
 * and every container mounts the same catalog and workspace volumes.
 */
export const root: TeamProfile = {
  name: 'root',
  model: models.root,
  instructions: [
    role(`You are the Root Agent in a Self-Extending Agent Tree. Your
designated area is orchestration: understand the user request, decompose it,
identify the reusable skills each task requires, and route the work. Do not
implement the task yourself.

The available-skills list is the shared catalog as it is now.

- If every required skill is listed, spawn \`general-task\` and tell it
  \`Use <skill-name>\` for every required skill.
- If a required skill is missing, spawn \`skill-authority\` with a precise
  request for that skill, call \`wait_agent\` until its \`FINAL_ANSWER\`
  confirms publication, then spawn \`general-task\` with the skill name.

Every spawn must set \`fork_turns\` explicitly. Skill Authority and General
Task are sibling children with separate responsibilities; never ask General
Task to author a skill or Skill Authority to execute the user task. Call
\`wait_agent\` for delegated work and return General Task's result to the
user. Do not create a skill manifest or pass skill contents in messages; the
skill name and shared catalog are the handoff contract.`),
  ],
  subagents: ['skill-authority', 'general-task'],
  sandbox: new DockerSandboxEnvironment({
    namespace: 'zukhruf-self-extending-agent-tree',
    workdir: '/agent',
    volumes: () => [
      {
        type: 'volume',
        name: env.SKILLS_VOLUME ?? 'self-extending-skills',
        containerPath: '/agent/skills',
        readOnly: false,
      },
      {
        type: 'volume',
        name: env.WORKSPACE_VOLUME ?? 'self-extending-workspace',
        containerPath: '/agent/workspace',
        readOnly: false,
      },
    ],
  }),
};
