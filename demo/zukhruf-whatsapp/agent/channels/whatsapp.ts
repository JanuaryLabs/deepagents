import { POST, defineChannel } from 'eve/channels';
import { routeAuth } from 'eve/channels/auth';
import { z } from 'zod';

import { operator } from '../lib/operator.ts';
import { memberAddress, participants } from '../lib/participants.ts';

const notification = z.object({ message: z.string().min(1) });

/**
 * The WhatsApp service's delivery into one member's inbox: a message to a
 * group member reaches that member's session, started on its first message.
 */
export default defineChannel({
  routes: [
    POST(
      '/eve/v1/whatsapp/groups/:group/members/:member/messages',
      async (request, { from, params }) => {
        const auth = await routeAuth(request, [operator]);
        if (auth instanceof Response) return auth;
        if (!participants.has(params.member)) {
          return Response.json(
            {
              ok: false,
              code: 'unknown_member',
              error: `No participant is named "${params.member}".`,
            },
            { status: 404 },
          );
        }
        const body = notification.safeParse(await request.json());
        if (!body.success) {
          return Response.json(
            { ok: false, code: 'invalid_message', error: body.error.message },
            { status: 400 },
          );
        }
        const delivery = await from(
          memberAddress(params.group, params.member),
        ).send(body.data.message, { auth });
        return Response.json(
          { sessionId: delivery.sessionId, deliveryId: delivery.deliveryId },
          { status: 202 },
        );
      },
    ),
  ],
});
