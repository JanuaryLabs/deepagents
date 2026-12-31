import { errors } from '../error-scope.ts';

/**
 * An answer came to an approval of the turn that eve no longer waits for: it
 * was answered, a message that joined the turn withdrew it, or the turn
 * ended. eve would hand the answers to the model as a new message, so the
 * channel refuses them.
 */
export class StaleTurnError extends Error {
  override readonly name = 'StaleTurnError';
  static {
    errors.brand(this, 'StaleTurnError');
  }
  /** Ours, the assistant message's id. */
  readonly turnId: string;

  constructor(turnId: string) {
    super(`The approvals of turn ${turnId} are no longer open.`);
    this.turnId = turnId;
  }
}
