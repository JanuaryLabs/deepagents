import type { ConversationId } from '@deepagents/sessions';

import {
  type InterAgentCommunication,
  InterAgentCommunicationTypes,
  type MailboxEndTurnResult,
  type MailboxEnqueueResult,
} from '../types.ts';

export type Signal = AbortSignal | undefined;

/**
 * The SQL of one engine for each verb of the mailbox; `MailboxStore` has the
 * rest. A write takes turns with every other write to its recipient.
 */
export interface MailboxDriver {
  /**
   * Makes the tables fit. Undefined when nothing is left to wait for, so that
   * a SQLite verb runs its SQL before its call returns.
   */
  provision(signal: Signal): Promise<void> | undefined;
  beginTurn(
    recipient: ConversationId,
    turnId: string,
    signal: Signal,
  ): Promise<void>;
  /** Stores nothing when pending mail has its id, or when it is terminal and was drained. */
  enqueue(
    communication: InterAgentCommunication,
    signal: Signal,
  ): Promise<MailboxEnqueueResult>;
  endTurn(
    recipient: ConversationId,
    turnId: string,
    signal: Signal,
  ): Promise<MailboxEndTurnResult>;
  hasPending(recipient: ConversationId, signal: Signal): Promise<boolean>;
  hasPendingTriggerTurn(
    recipient: ConversationId,
    signal: Signal,
  ): Promise<boolean>;
  /**
   * Removes and gives the first `take(pending)` of the pending mail, the oldest
   * first, and keeps the ids of the terminal ones.
   */
  drain(
    recipient: ConversationId,
    take: (pending: readonly InterAgentCommunication[]) => number,
    signal: Signal,
  ): Promise<InterAgentCommunication[]>;
  forget(recipient: ConversationId, signal: Signal): Promise<void>;
}

/**
 * Whether the id of the mail is kept once it is drained. Ordinary mail has a
 * random id and needs no permanent dedup state after its FIFO consumption.
 */
export function isTerminal({ type }: InterAgentCommunication): boolean {
  return type === InterAgentCommunicationTypes.FinalAnswer;
}
