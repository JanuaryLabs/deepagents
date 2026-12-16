import { httpBasic } from 'eve/channels/auth';
import { eveChannel } from 'eve/channels/eve';

const operator = 'test';
const basic = httpBasic({
  username: operator,
  password: process.env.TEST_EVE_PASSWORD ?? '',
});

/**
 * eve's own channel, for the mirror's client: the sessions the deepagents
 * channel creates belong to their people, so the operator reads them through
 * `sessionAccess`. It also reads `GET /eve/v1/info`, the test's oracle of the
 * agent's name.
 */
export default eveChannel({
  auth: [
    async (request: Request) => {
      const principal = await basic(request);
      return principal ? { ...principal, allowAgentInfo: true } : principal;
    },
  ],
  sessionAccess: (caller) => caller.principalId === operator,
});
