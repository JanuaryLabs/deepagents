import { participants } from './agent/lib/participants.ts';
import { WhatsAppGroup } from './whatsapp.ts';

const message =
  'I am considering launching a local-first AI product for small businesses. What should I think about first?';

console.log('Zukhruf WhatsApp group\n');

await using group = await WhatsAppGroup.create({
  baseUrl: 'http://127.0.0.1:3000',
  credentials: {
    username: 'whatsapp',
    password: process.env.WHATSAPP_PASSWORD ?? '',
  },
  participants: [...participants.keys()],
  onMessage: ({ author, content }) => {
    console.log(`${author}: ${content}\n`);
  },
});

await group.send(message);
