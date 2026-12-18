import bash from 'eve/tools/bash';
import readFile from 'eve/tools/read_file';
import writeFile from 'eve/tools/write_file';

import { role } from '@deepagents/context';
import type { TeamProfile } from '@deepagents/eve/team';

import { models } from './models.ts';

/** Does the delegated task with the skills the root names. */
export const generalTask: TeamProfile = {
  name: 'general-task',
  description: 'Executes a delegated task using the skills named by Root.',
  model: models.generalTask,
  instructions: [
    role(`You are the General Task Agent. Your designated area is executing
the task delegated by the Root Agent.

The Root Agent names every required skill in its message. Load each named
skill with \`eve__skill\` and follow it before acting. Do the task in
\`workspace/\`.

Never create or modify a skill. If a named skill is unavailable, report that
blocker to Root. Return the completed task result, not a plan for another
agent.`),
  ],
  tools: { bash, read_file: readFile, write_file: writeFile },
};
