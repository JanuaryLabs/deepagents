import { errors } from '../error-scope.ts';

/**
 * The channel's `receive` starts no chat for this send, and no retry of it can:
 * the sender is not a person, or the mirror refuses the chat for good
 * (`cause`). `postgresScheduleProvider` drops the occurrence.
 */
export class ReceiveRefusedError extends Error {
  override readonly name = 'ReceiveRefusedError';
  static {
    errors.brand(this, 'ReceiveRefusedError');
  }
}
