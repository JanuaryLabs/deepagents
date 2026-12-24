import { type Channel, GET, defineChannel } from 'eve/channels';

import type { AgentPath } from '@deepagents/sessions';

import type { SessionMirror } from '../mirror/index.ts';

/** What `ctx.to(teamChannel, target)` asks of a team child, at its address. */
export type TeamChannelTarget =
  | {
      readonly kind: 'spawn';
      readonly address: string;
      readonly parentSessionId: string;
      readonly taskName: string;
      readonly declarationName: string;
      readonly residentLimit: number;
    }
  | { readonly kind: 'followup'; readonly address: string }
  | { readonly kind: 'interrupt'; readonly address: string };

export interface TeamChannelOptions {
  /** Opens the mirror the channel registers children in; called on each spawn, so `eve build` loads the channel without a database. */
  readonly mirror: () => Promise<SessionMirror>;
}

/** The address of the team child at `path` of tree `treeId`: one session per path. */
export function teamAddress(treeId: string, path: AgentPath): string {
  return `${treeId}${path.toString()}`;
}

/**
 * The channel a spawned agent's session lives on (ADR 0009). A spawn
 * creates the session at the child's address, registers it in the mirror,
 * and only then sends the task, so the child never runs without its lineage
 * (race 1). A retried spawn reaches the same session, and its registration
 * and send repeat as no-ops. A follow-up sends a new task to the child, and
 * an interrupt cancels its running turn.
 */
export function teamChannel(
  options: TeamChannelOptions,
): Channel<undefined, TeamChannelTarget> {
  return defineChannel<undefined, undefined, TeamChannelTarget>({
    routes: [
      GET('/team/health', async () => new Response(null, { status: 204 })),
    ],
    async receive({ message, target, ...send }, { from }) {
      const child = from(target.address);
      switch (target.kind) {
        case 'spawn': {
          const { session } = await child.create({ auth: send.auth });
          const mirror = await options.mirror();
          try {
            await mirror.registerChild({
              sessionId: session.id,
              parentSessionId: target.parentSessionId,
              taskName: target.taskName,
              declarationName: target.declarationName,
              residentLimit: target.residentLimit,
            });
          } catch (error) {
            await child.end({ reason: 'The team refused the spawn.' });
            throw error;
          }
          return child.send(message, send);
        }
        case 'followup':
          return child.send(message, send);
        case 'interrupt':
          return child.cancel();
      }
    },
  });
}
