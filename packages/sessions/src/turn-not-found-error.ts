import { errors } from './error-scope.ts';

/** A turn id the conversation never issued reads as absent, so another conversation's turn is never confirmed. */
export class TurnNotFoundError extends Error {
  override readonly name = 'TurnNotFoundError';
  static {
    errors.brand(this, 'TurnNotFoundError');
  }
  readonly turnId: string;

  constructor(turnId: string) {
    super(`turn "${turnId}" does not exist`);
    this.turnId = turnId;
  }
}
