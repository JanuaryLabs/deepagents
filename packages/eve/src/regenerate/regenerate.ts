import type { UIMessage } from 'ai';
import type { MessageContent, MessagePart } from 'eve/client';
import type { Delivery } from 'eve/sessions';

import type { ConversationId } from '@deepagents/sessions';

import type { SessionMirror } from '../mirror/index.ts';
import type { RegenerateMarks } from './regenerate-marks.ts';
import { RegenerateRefusedError } from './regenerate-refused-error.ts';

export interface RegenerateOptions {
  readonly marks: RegenerateMarks;
  readonly mirror: Pick<SessionMirror, 'session' | 'read' | 'supersede'>;
  readonly conversation: ConversationId;
  /** Sends to the conversation's eve session as the caller, as the channel's `from(address).send(message, { auth })` does. */
  readonly send: (message: MessageContent) => Promise<Delivery>;
}

/**
 * Regenerates the conversation's latest answer in its own session: marks the
 * latest turn as superseded, in the marks and in the mirror, and sends the
 * turn's message again, so the next model call reads the history without the
 * old exchange (`regenerateCompaction`), and the mirror hides it once it
 * commits that compaction. Throws
 * `RegenerateRefusedError`, having changed nothing, when there is no settled
 * turn with a person's message, or the latest turn is the one the last
 * regenerate superseded; the mirror's errors as its calls throw them. A
 * caller serializes the regenerates and sends of one session.
 */
export async function regenerate(
  options: RegenerateOptions,
): Promise<Delivery> {
  const { marks, mirror, conversation } = options;
  const { sessionId, latest } = await mirror.session(conversation);
  if (latest === undefined) {
    throw new RegenerateRefusedError(conversation.chatId, {
      reason: 'no-turn',
    });
  }
  const { turnId } = latest;
  if (latest.status === 'inProgress') {
    throw new RegenerateRefusedError(conversation.chatId, {
      reason: 'in-progress',
      turnId,
    });
  }
  // The mirror can lag eve: until it records the re-sent turn, the latest
  // turn it knows is the one the last regenerate superseded.
  if ((await marks.superseded(sessionId))?.turnId === turnId) {
    throw new RegenerateRefusedError(conversation.chatId, {
      reason: 'superseded',
      turnId,
    });
  }
  const read = await mirror.read(conversation);
  const turn = read.turns.find((each) => each.turnId === latest.agentTurnId);
  const message = read.messages
    .filter(
      (each) => each.role === 'user' && turn?.messageIds.includes(each.id),
    )
    .flatMap(sentParts);
  if (message.length === 0) {
    throw new RegenerateRefusedError(conversation.chatId, {
      reason: 'no-message',
      turnId,
    });
  }
  await marks.mark(sessionId, { turnId });
  await mirror.supersede(conversation, turnId);
  return options.send(message);
}

/** A person's message as eve takes it again: its text, and each file by the public URL eve recorded. */
function sentParts(message: UIMessage): MessagePart[] {
  return message.parts.flatMap((part): MessagePart[] => {
    if (part.type === 'text') return [{ type: 'text', text: part.text }];
    if (part.type !== 'file') return [];
    return [
      {
        type: 'file',
        mediaType: part.mediaType,
        data: new URL(part.url),
        ...(part.filename === undefined ? {} : { filename: part.filename }),
      },
    ];
  });
}
