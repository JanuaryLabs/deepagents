import type { ChatStatus, UIMessage } from 'ai';
import { isReasoningUIPart, isTextUIPart, isToolUIPart } from 'ai';

import { isRecord } from '@deepagents/context/browser';

import { isCommentaryTextPart } from '../trajectory-segments.ts';

/** The line of a turn in flight; `placeholder` when nothing in it says more. */
export function thinking(
  status: ChatStatus,
  message: UIMessage | undefined,
  placeholder: string,
) {
  if (status === 'error' || status === 'ready') {
    return null;
  }
  if (!message) {
    return null;
  }
  if (message.role !== 'assistant') {
    return placeholder;
  }
  for (let i = message.parts.length - 1; i >= 0; i--) {
    const part = message.parts[i];
    if (isTextUIPart(part) && isCommentaryTextPart(part) && part.text) {
      return part.text;
    }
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
