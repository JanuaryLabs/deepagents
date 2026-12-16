/**
 * Approval answers came on an assistant message whose turn is no longer the
 * session's latest: eve would hand them to the model as a new message, so
 * the channel refuses them and runs nothing.
 */
export class StaleTurnError extends Error {
  /** Ours, the assistant message's id. */
  readonly turnId: string;

  constructor(turnId: string) {
    super(`Turn ${turnId} is not the latest turn of its session.`);
    this.name = 'StaleTurnError';
    this.turnId = turnId;
  }
}
