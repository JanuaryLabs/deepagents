import type { ConversationId } from '../conversation-id.ts';
import {
  type ChildActivity,
  type ChildProgress,
  childActivityMetadataSchema,
} from './child-progress.ts';

/** Why an active conversation is not making progress on its own. */
export type ConversationActiveFlag = 'waitingOnApproval' | 'waitingOnUserInput';

/**
 * Codex-shaped conversation status (`thread/status/changed`): a conversation
 * is `active` while durable work is queued or running, or while its head turn
 * waits on a host decision; `systemError` after its latest turn failed.
 */
export type ConversationStatus =
  | { type: 'idle' }
  | { type: 'active'; activeFlags: readonly ConversationActiveFlag[] }
  | { type: 'systemError' };

export interface ConversationStatusChange {
  type: 'change';
  conversation: ConversationId;
  status: ConversationStatus;
  child?: ChildProgress;
}

/** Codex's `thread/deleted`: the conversation has no chat and no turn left. */
export interface ConversationDeleted {
  type: 'deleted';
  conversation: ConversationId;
}

/** Codex's `thread/archived`: the conversation's tree was archived. */
export interface ConversationArchived {
  type: 'archived';
  conversation: ConversationId;
}

/** Codex's `thread/unarchived`: the conversation's tree is no longer archived. */
export interface ConversationUnarchived {
  type: 'unarchived';
  conversation: ConversationId;
}

/** Codex's `thread/name/updated`: the root conversation was renamed to `title`. */
export interface ConversationTitled {
  type: 'titled';
  conversation: ConversationId;
  title: string;
}

export type ConversationStatusEvent =
  | ConversationStatusChange
  | ConversationDeleted
  | ConversationArchived
  | ConversationUnarchived
  | ConversationTitled
  | { type: 'reset' };

/**
 * `metadata` with `activity` as the receipt of its kind, or `undefined` when
 * the chat already holds it or a later one.
 */
export function withChildActivity(
  metadata: Record<string, unknown> | undefined,
  activity: ChildActivity,
): Record<string, unknown> | undefined {
  const zukhruf = childActivityMetadataSchema.parse(metadata?.zukhruf);
  const activities = zukhruf.childActivities;
  const previous = activities[activity.type];
  if (previous?.id === activity.id || (previous && previous.at > activity.at)) {
    return undefined;
  }
  return {
    ...metadata,
    zukhruf: {
      ...zukhruf,
      childActivities: { ...activities, [activity.type]: activity },
    },
  };
}
