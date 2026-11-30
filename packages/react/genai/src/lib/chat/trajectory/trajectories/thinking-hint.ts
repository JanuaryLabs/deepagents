import type { UIMessage } from 'ai';
import { isReasoningUIPart, isTextUIPart, isToolUIPart } from 'ai';

import { isRecord } from '@deepagents/context/browser';

import { buildMessageTrajectory } from '../trajectory-segments.ts';

/** The line of a turn in flight; `placeholder` when nothing in it says more. */
export function thinking(
  running: boolean,
  message: UIMessage | undefined,
  placeholder: string,
) {
  if (!running) {
    return null;
  }
  if (!message) {
    return null;
  }
  if (message.role !== 'assistant') {
    return placeholder;
  }
  // Narration that ends the message, its step not started yet.
  const tail = buildMessageTrajectory(message.parts).segments.at(-1);
  if (tail?.kind === 'preamble') {
    const narration = tail.parts.map(({ part }) => part.text).join('');
    if (narration) return narration;
  }
  for (let i = message.parts.length - 1; i >= 0; i--) {
    const lastPart = message.parts[i];
    if (isReasoningUIPart(lastPart) && lastPart.text) {
      return lastPart.text;
    }
    if (isToolUIPart(lastPart)) {
      const input = lastPart.input;
      if (isRecord(input)) {
        const candidates = ['reasoning', 'thoughts', 'thought', 'hint'];
        for (const candidate of candidates) {
          const value = input[candidate];
          if (typeof value === 'string' && value.length > 0) {
            return value;
          }
        }
      }
      return lastPart.toolCallId;
    }
    if (isTextUIPart(lastPart) && lastPart.text) {
      return '';
    }
  }
  return placeholder;
}
