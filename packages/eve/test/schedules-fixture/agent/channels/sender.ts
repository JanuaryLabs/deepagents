import { POST, defineChannel } from 'eve/channels';
import { z } from 'zod';

import deepagents from './deepagents.ts';

const sendSchema = z.object({
  auth: z
    .object({
      attributes: z.record(z.string(), z.string()),
      authenticator: z.string(),
      principalId: z.string(),
      principalType: z.string(),
    })
    .nullable(),
  message: z.string(),
});

/**
 * A channel that starts chats on the deepagents channel for the sender its
 * request names: `202` with eve's session, or `409` with the names of the
 * refusal and its cause.
 */
export default defineChannel({
  routes: [
    POST('/sender', async (request, { to }) => {
      const { auth, message } = sendSchema.parse(await request.json());
      try {
        const { sessionId } = await to(deepagents, {}).send(message, { auth });
        return Response.json({ sessionId }, { status: 202 });
      } catch (error) {
        if (!Error.isError(error)) throw error;
        return Response.json(
          {
            refusal: error.name,
            cause: Error.isError(error.cause) ? error.cause.name : null,
          },
          { status: 409 },
        );
      }
    }),
  ],
});
