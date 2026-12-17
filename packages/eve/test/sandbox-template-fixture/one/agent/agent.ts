// Copied unchanged from sandbox-fixture/agent/agent.ts (strike 2): eve refuses a root
// agent/sandbox.ts beside an agent/sandbox/ folder, so this overlay cannot layer on
// sandbox-fixture. Mirror every fix in both files.
import { defineAgent } from 'eve';

import {
  scriptedModel,
  text,
  toolCall,
  userText,
} from '@deepagents/eve-testing/model';

/** A user message is a command for eve's `bash` tool; the reply is the tool's output. */
const model = scriptedModel({
  answer: ({ prompt }) => {
    const last = prompt.at(-1);
    return last?.role === 'tool'
      ? text(
          JSON.stringify(
            last.content.flatMap((part) =>
              part.type === 'tool-result' ? [part.output] : [],
            ),
          ),
        )
      : toolCall('bash', { command: userText(last) });
  },
});

export default defineAgent({
  model,
  modelContextWindowTokens: 64_000,
  experimental: { workflow: { world: '#world', retention: 'default' } },
});
