import { GET, defineChannel } from 'eve/channels';

/**
 * Where the reminders' sessions start: `to(reminder, { address })` from a
 * schedule's `run`. A schedule's callback holds another module instance of
 * this channel than eve registered, and eve matches the two by their route
 * set, so the channel has one route of its own.
 */
export const reminder = defineChannel<
  undefined,
  undefined,
  { readonly address: string }
>({
  routes: [
    GET('/reminder/health', async () => new Response(null, { status: 204 })),
  ],
  async receive({ message, target, ...send }, { from }) {
    return from(target.address).send(message, send);
  },
});
