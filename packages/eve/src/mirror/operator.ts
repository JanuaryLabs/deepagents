import { type HttpBasicCredentials, httpBasic } from 'eve/channels/auth';
import { type EveChannel, eveChannel } from 'eve/channels/eve';
import { Client } from 'eve/client';

/**
 * eve's own channel, for the mirror's operator: the sessions belong to their
 * people, so it admits the operator to every session (`sessionAccess`), and
 * to `GET /eve/v1/info` (`allowAgentInfo`), where the deepagents channel reads
 * the agent's model and subagents. The host exports it from
 * `agent/channels/eve.ts`.
 */
export function operatorChannel(operator: HttpBasicCredentials): EveChannel {
  const basic = httpBasic(operator);
  return eveChannel({
    auth: [
      async (request: Request) => {
        const principal = await basic(request);
        return principal ? { ...principal, allowAgentInfo: true } : principal;
      },
    ],
    sessionAccess: (caller) => caller.principalId === operator.username,
  });
}

/** The eve client that signs in as the operator `operatorChannel` admits: for `SessionMirror.open` and `deepagentsChannel({ client })`. */
export function operatorClient(
  operator: HttpBasicCredentials,
  baseUrl: string,
): Client {
  return new Client({ baseUrl, auth: { basic: operator } });
}
