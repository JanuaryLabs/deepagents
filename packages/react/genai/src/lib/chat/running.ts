import type { ChatStatus } from 'ai';

/** The chat's run is active: the AI SDK has sent the request or is reading its stream. */
export function isRunning(status: ChatStatus): boolean {
  return status === 'submitted' || status === 'streaming';
}
