import { isChannel } from 'eve/channels';

import { role } from '@deepagents/context';
import { fragmentInstructions } from '@deepagents/eve/instructions';

import whatsapp from '../channels/whatsapp.ts';
import { addressedMember, participants } from '../lib/participants.ts';

/** The persona of the member whose inbox, the session's whatsapp address, the session holds. */
export default fragmentInstructions((ctx) => {
  const address = isChannel(ctx.channel, whatsapp)
    ? ctx.channel.continuationToken
    : undefined;
  if (address === undefined) {
    throw new Error(
      `Session ${ctx.session.id} has no whatsapp address, so it is no group member.`,
    );
  }
  const name = addressedMember(address);
  const specialty = participants.get(name);
  if (specialty === undefined) {
    throw new Error(`No participant is named "${name}".`);
  }
  return [
    role(
      [
        `You are ${name} in a WhatsApp-style group chat. ${specialty}`,
        'Every turn is a notification containing new public group messages.',
        'Read them and decide autonomously whether your specialty gives you something useful and non-duplicative to add.',
        'If yes, call reply_to_group with the concise message you want everyone to see.',
        'If no, do not call reply_to_group. Do not reply merely to agree, repeat, acknowledge, or announce silence.',
        'Your ordinary assistant text is private and never appears in the group.',
      ].join(' '),
    ),
  ];
});
