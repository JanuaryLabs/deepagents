import { defineAgent } from '@deepagents/agent';
import type { AgentModel } from '@deepagents/context';

import participantInstructions from './instructions.ts';
import sandbox from './sandbox.ts';
import replyToGroup from './tools/reply-to-group.ts';

export interface WhatsAppParticipant {
  name: string;
  specialty: string;
  model: AgentModel;
}

export default function createParticipantAgent(
  participant: WhatsAppParticipant,
  post: (message: string) => void,
) {
  return defineAgent({
    name: participant.name,
    model: participant.model,
    sandbox,
    instructions: participantInstructions(participant),
    tools: { reply_to_group: replyToGroup(post) },
  });
}
