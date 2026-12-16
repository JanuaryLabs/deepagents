import { defineDynamic, defineInstructions } from 'eve/instructions';

import { ConversationNotFoundError } from '@deepagents/sessions';
import type { PostgresMailboxStore } from '@deepagents/team';

import type { SessionMirror } from '../mirror/index.ts';
import { renderInterAgentCommunication } from './team-mail-envelope.ts';

export interface TeamInstructionsOptions {
  /** Opened on the first model call of a turn, so `eve build` loads the module without a database. */
  readonly mirror: () => Promise<SessionMirror>;
  /** On the mirror's schema; opened as `mirror` is. */
  readonly mailbox: () => Promise<PostgresMailboxStore>;
}

/**
 * The eve dynamic that hands an agent its queued mail at the start of its
 * next turn, as Codex's `drainLeadingQueueOnly` does: the leading queue-only
 * mail is consumed once per turn, its envelopes join the history as one user
 * message ahead of the turn's input, and an idle agent is never woken (ADR
 * 0009). A session the mirror does not hold has no mail.
 */
export function teamInstructions(options: TeamInstructionsOptions) {
  return defineDynamic(async (ctx) => {
    if (!ctx.turn) return null;
    const envelopes = await ctx.memo(['team-mail', ctx.turn.id], async () => {
      const mirror = await options.mirror();
      let thread;
      try {
        thread = await mirror.thread(ctx.session.id);
      } catch (error) {
        if (error instanceof ConversationNotFoundError) return [];
        throw error;
      }
      const mailbox = await options.mailbox();
      const mail = await mailbox.drainLeadingQueueOnly(thread.conversation);
      return mail.map(renderInterAgentCommunication);
    });
    return envelopes.length === 0
      ? null
      : defineInstructions({ role: 'user', content: envelopes.join('\n\n') });
  });
}
