import type { ToolUIPart } from 'ai';

/** A tool call with no output yet is aborted once the run no longer writes its message. */
export function isToolStateAborted(
  state: ToolUIPart['state'] | undefined,
  running: boolean,
): boolean {
  if (running) return false;
  return state === 'input-streaming' || state === 'input-available';
}

export function isToolAborted(part: ToolUIPart, running: boolean): boolean {
  return isToolStateAborted(part.state, running);
}
