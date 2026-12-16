import type { UIMessage } from 'ai';

import {
  hasPendingClientInput,
  hasUnansweredApprovals,
} from '../approval-predicates.ts';
import type { SessionTurnStatus } from '../session-read.ts';
import type { ConversationActiveFlag, ConversationStatus } from './status.ts';

/** What a conversation's status is decided from. While a turn runs, nothing else counts. */
export type ConversationStatusFacts =
  | { readonly activity: 'running' }
  | {
      readonly activity: 'idle' | 'queued';
      /** The last message of the conversation's chain. */
      readonly head: UIMessage | undefined;
      /** The status of the conversation's last turn; absent before its first. */
      readonly lastTurn: SessionTurnStatus | undefined;
    };

export function decideConversationStatus(
  facts: ConversationStatusFacts,
): ConversationStatus {
  if (facts.activity === 'running') return { type: 'active', activeFlags: [] };
  // A continuation in progress carries the host's answer; once it ends,
  // however it ended, the head's open tool calls wait again.
  const activeFlags =
    facts.lastTurn !== 'inProgress' && facts.head?.role === 'assistant'
      ? activeFlagsOf(facts.head)
      : [];
  if (facts.activity === 'queued' || activeFlags.length > 0) {
    return { type: 'active', activeFlags };
  }
  if (facts.lastTurn === 'failed') return { type: 'systemError' };
  return { type: 'idle' };
}

function activeFlagsOf(message: UIMessage): ConversationActiveFlag[] {
  const flags: ConversationActiveFlag[] = [];
  if (hasUnansweredApprovals(message)) flags.push('waitingOnApproval');
  if (hasPendingClientInput(message)) flags.push('waitingOnUserInput');
  return flags;
}
