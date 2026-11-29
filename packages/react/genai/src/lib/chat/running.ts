import type { ChatStatus } from 'ai';

/**
 * The chat runs from a submit until the server ends the turn: the AI SDK has
 * sent the request or reads its stream, or ChatManager's submissions runner
 * holds a job, a Stop whose cancel the server has not answered or a submit not
 * yet handed to the chat. The AI SDK's status reads `ready` as soon as Stop
 * closes the stream, seconds before the server's cancel may answer.
 */
export function isRunning(status: ChatStatus, runnerBusy: boolean): boolean {
  return status === 'submitted' || status === 'streaming' || runnerBusy;
}
