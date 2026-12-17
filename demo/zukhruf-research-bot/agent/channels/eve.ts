import { httpBasic } from 'eve/channels/auth';
import { eveChannel } from 'eve/channels/eve';

import { operator } from '../lib/operator.ts';

const basic = httpBasic(operator);

/**
 * eve's own session routes, for the mirror's client: the chats belong to
 * their person, so the operator reads them through `sessionAccess`, and the
 * deepagents channel reads the agent's name from `/eve/v1/info`.
 */
export default eveChannel({
  auth: [
    async (request: Request) => {
      const principal = await basic(request);
      return principal ? { ...principal, allowAgentInfo: true } : principal;
    },
  ],
  sessionAccess: (caller) => caller.principalId === operator.username,
});
