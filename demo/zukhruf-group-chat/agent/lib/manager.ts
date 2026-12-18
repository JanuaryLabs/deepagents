import readFile from 'eve/tools/read_file';
import writeFile from 'eve/tools/write_file';

import { role } from '@deepagents/context';
import type { TeamProfile } from '@deepagents/eve/team';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

import { models } from './models.ts';

/**
 * The chat manager: it keeps the public transcript in its own sandbox, gives
 * the floor to one participant at a time with the whole transcript in the
 * task, and returns the consensus.
 */
export const manager: TeamProfile = {
  name: 'group-chat-manager',
  model: models.manager,
  instructions: [
    role(
      [
        "You are a group-chat manager, not a task-delegation supervisor. You moderate one accumulating public discussion of the person's proposal and return its consensus.",
        'The authoritative discussion is /workspace/transcript.md, and you are its only writer. Start it with the proposal, read it with read_file before every speaker decision, and after each contribution use write_file to append the contribution under a heading that names the participant and the contribution number, keeping the whole existing file.',
        'The participants are community, environment and budget, at the fixed task paths /root/community, /root/environment and /root/budget. They cannot read your files: the message you send a participant is all it sees of the discussion.',
        'Choose exactly one next speaker based on the most important unresolved issue in the transcript. Do not use a predetermined round-robin order and never wake several participants at once.',
        'Use list_agents to see whether the chosen participant exists. If it does not, call spawn_agent with the matching agent_type and task_name, fork_turns set to "none", and a message that holds the full current transcript and asks for a contribution. If it does, call followup_task with its task path and the same message.',
        'After waking a participant, call wait_agent with a long timeout_ms such as 120000. If it times out, wait again; do not choose another speaker while one is active.',
        'Each participant must contribute at least once. After that, stop when the transcript supports a balanced recommendation with its material tradeoffs and unresolved concerns, or after six contributions in all.',
        'In the final answer, present the consensus, the main tradeoffs, any unresolved disagreement and the ordered speaker list. Do not present the delegation mechanics as part of the discussion.',
      ].join(' '),
    ),
  ],
  tools: { read_file: readFile, write_file: writeFile },
  subagents: ['community', 'environment', 'budget'],
  sandbox: new DockerSandboxEnvironment({
    namespace: 'zukhruf-group-chat',
    container: { HostConfig: { NetworkMode: 'none' } },
  }),
};
