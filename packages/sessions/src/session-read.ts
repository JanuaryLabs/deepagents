import type { UIMessage } from 'ai';

import { AgentTurnId } from './agent-turn-id.ts';
import { isModelOnlyMessage } from './content-kind.ts';
import type { ConversationId } from './conversation-id.ts';
import type { ConversationStatus } from './conversation-status/status.ts';

/** Codex's `TurnStatus` wire values (`app-server-protocol/src/protocol/v2/turn.rs`). */
export type SessionTurnStatus =
  'completed' | 'interrupted' | 'failed' | 'inProgress';

/** One turn of the session read, as Codex's `Turn`: its items are the `messages` whose ids it lists. */
export interface SessionTurn {
  readonly turnId: string;
  readonly status: SessionTurnStatus;
  readonly messageIds: readonly string[];
  /** The stream's error; only a failed turn has one. */
  readonly error?: string;
}

/**
 * What a UI reads of a session, as Codex's `thread/read`: the messages a
 * person sees, without the user messages written for the model only, and each
 * turn's status, so an interrupted turn draws as a notice.
 */
export interface SessionRead {
  readonly messages: UIMessage[];
  readonly turns: readonly SessionTurn[];
  readonly status: ConversationStatus;
  /** When the session was archived; absent while it is not. */
  readonly archivedAt?: number;
}

interface OpenTurn {
  readonly turnId: string;
  readonly messageIds: string[];
}

/**
 * What a session read is made of. `chain` holds only stored messages; a
 * question the queue still carries is `current`, the queue's active or
 * oldest eligible turn, and is never in the chain until its worker records it.
 * `streams` holds each turn's status by turn id; only a failed turn has an
 * error. `current.question` is set only when the current turn is a user's
 * submitted question.
 */
export interface SessionSource {
  readonly chain: readonly UIMessage[];
  readonly streams: ReadonlyMap<
    string,
    { readonly status: SessionTurnStatus; readonly error?: string }
  >;
  readonly current?: {
    readonly streamId: string;
    readonly question?: UIMessage;
  };
}

/**
 * Groups the chain into turns and drops the model-only user messages. A user
 * message opens its turn (the turn id comes from the message id, as enqueue
 * derives it); an assistant message whose id is another turn id of the
 * conversation opens that turn (a mailbox wake has no user message); any
 * other assistant message joins the open turn. A turn's assistant
 * placeholder with no parts yet is not a message to show. A cancelled turn
 * that is still the queue's current one reads in progress: its worker is
 * still writing the partial answer and the marker, and Codex sets
 * interrupted only after both are recorded. A user's question that is the
 * current turn but not yet stored (queued with nothing ahead of it, or held
 * by a worker before it records the input) is Codex's started turn: it
 * reads as its question under an in-progress turn, with the id the chain
 * will store it under. A question queued behind another turn is not listed.
 */
export function projectSession(
  conversation: ConversationId,
  { chain, streams, current }: SessionSource,
): Pick<SessionRead, 'messages' | 'turns'> {
  const prefix = AgentTurnId.prefixOf(conversation);
  const messages: UIMessage[] = [];
  const opened: OpenTurn[] = [];
  for (const message of chain) {
    if (message.role === 'user') {
      if (isModelOnlyMessage(message)) continue;
      opened.push({
        turnId: AgentTurnId.fromRequest(conversation, message.id).toString(),
        messageIds: [],
      });
    } else if (
      message.role === 'assistant' &&
      message.id.startsWith(prefix) &&
      message.id !== opened.at(-1)?.turnId
    ) {
      opened.push({ turnId: message.id, messageIds: [] });
    }
    if (message.role === 'assistant' && message.parts.length === 0) continue;
    messages.push(message);
    opened.at(-1)?.messageIds.push(message.id);
  }
  const turns: SessionTurn[] = opened.map(({ turnId, messageIds }) => {
    const stream = streams.get(turnId);
    // A turn with no stream row was forked from the parent's history.
    if (!stream) return { turnId, status: 'completed', messageIds };
    return {
      turnId,
      status:
        stream.status === 'interrupted' && turnId === current?.streamId
          ? 'inProgress'
          : stream.status,
      messageIds,
      ...(stream.status === 'failed' && stream.error !== undefined
        ? { error: stream.error }
        : {}),
    };
  });
  if (
    current?.question &&
    !opened.some(({ turnId }) => turnId === current.streamId)
  ) {
    messages.push(current.question);
    turns.push({
      turnId: current.streamId,
      status: 'inProgress',
      messageIds: [current.question.id],
    });
  }
  return { messages, turns };
}
