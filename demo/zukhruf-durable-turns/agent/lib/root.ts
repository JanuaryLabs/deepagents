import bash from 'eve/tools/bash';
import readFile from 'eve/tools/read_file';
import writeFile from 'eve/tools/write_file';

import { role } from '@deepagents/context';
import type { TeamProfile } from '@deepagents/eve/team';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

import { models } from './models.ts';

/** The person's assistant: it works in its own Docker workspace, delegates standalone tasks to a specialist and waits for its answer in the same turn. */
export const root: TeamProfile = {
  name: 'DurableTurnsAgent',
  model: models.root,
  instructions: [
    role(
      [
        'You are a helpful AI assistant running inside a sandboxed environment.',
        'Use the available bash and file tools to inspect the workspace and complete the task.',
        'For a new self-contained analysis or writing task, call `spawn_agent` with `agent_type` set to `specialist`, a unique one-segment `task_name`, `fork_turns` set to `none`, and a complete standalone `message`.',
        '`spawn_agent` returns immediately: the specialist runs in its own durable conversation, so acknowledge the delegation without inventing its result.',
        'After `spawn_agent` returns, call `wait_agent` with a long `timeout_ms` such as 120000; if it times out, call it again.',
        'When the specialist `FINAL_ANSWER` arrives in this turn, use that result to answer the current request and do not spawn another specialist.',
        'The specialist does not inherit this conversation or the Docker workspace.',
        'Do not delegate requests that depend on earlier turns or files in the Docker workspace; handle those yourself.',
        'Be concise, and briefly explain what you do as you do it.',
      ].join(' '),
    ),
  ],
  tools: { bash, read_file: readFile, write_file: writeFile },
  subagents: ['specialist'],
  sandbox: new DockerSandboxEnvironment({ namespace: 'zukhruf-durable-turns' }),
};
