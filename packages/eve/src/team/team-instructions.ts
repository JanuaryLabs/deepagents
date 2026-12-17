import { position } from 'eve/events';
import { defineDynamic, defineInstructions } from 'eve/instructions';

import { ConversationNotFoundError } from '@deepagents/sessions';
import type { PostgresMailboxStore } from '@deepagents/team';

import type { SessionMirror } from '../mirror/index.ts';
import { renderInterAgentCommunication } from './team-mail-envelope.ts';

export interface TeamInstructionsOptions {
  /** Opened on the first model call, so `eve build` loads the module without a database. */
  readonly mirror: () => Promise<SessionMirror>;
  /** On the mirror's schema; opened as `mirror` is. */
  readonly mailbox: () => Promise<PostgresMailboxStore>;
}

/**
 * The eve dynamic that hands an agent the queue-only mail that reached it
 * before each model call, as Codex drains a running turn's pending input
 * before each sampling request (`get_pending_input` in
 * codex-rs/core/src/session/input_queue.rs): the leading queue-only mail is
 * consumed once, its envelopes join the history as one user message at that
 * point (ahead of the input on a turn's first call, after the latest tool
 * result later), and mail that lands after the turn's last model call waits
 * for the agent's next turn. An idle agent is never woken (ADR 0009). A
 * session the mirror does not hold has no mail.
 *
 * The memo is keyed on the session's position, which moves with every commit,
 * so each model call drains once, and an evaluation at a position already
 * drained gets the envelopes the memo kept.
 */
export function teamInstructions(options: TeamInstructionsOptions) {
  return defineDynamic(async (ctx) => {
    if (!ctx.turn) return null;
    const envelopes = await ctx.memo(
      ['team-mail', position(ctx.view)],
      async () => {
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
      },
    );
    return envelopes.length === 0
      ? null
      : defineInstructions({ role: 'user', content: envelopes.join('\n\n') });
  });
}
