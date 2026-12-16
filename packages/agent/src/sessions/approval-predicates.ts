import { type UIMessage, isToolUIPart } from 'ai';

const SETTLED_TOOL_STATES = new Set([
  'output-available',
  'output-error',
  'output-denied',
]);

/** The head assistant message holds a tool call the host has not approved or denied. */
export function hasUnansweredApprovals(message: UIMessage): boolean {
  return message.parts.some(
    (part) => isToolUIPart(part) && part.state === 'approval-requested',
  );
}

/**
 * The head assistant message holds a tool call whose output must come from
 * outside the runtime. A turn writes its assistant message at each step's
 * end, after the step's server-side tools executed, so `input-available` at
 * a head whose turn is not running is a client tool.
 */
export function hasPendingClientInput(message: UIMessage): boolean {
  return message.parts.some(
    (part) => isToolUIPart(part) && part.state === 'input-available',
  );
}

/** The head is an assistant message with a tool call that has not settled: it waits on the host or a client. */
export function isPausedHead(message: UIMessage | undefined): boolean {
  return (
    message?.role === 'assistant' &&
    message.parts.some(
      (part) => isToolUIPart(part) && !SETTLED_TOOL_STATES.has(part.state),
    )
  );
}
