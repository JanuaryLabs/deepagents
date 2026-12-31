import { errors } from '../error-scope.ts';

export type ReceiveRefusal =
  | { readonly reason: 'no-person' }
  | {
      readonly reason: 'mirror';
      readonly chatId: string;
      readonly cause: unknown;
    };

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

  constructor(refusal: ReceiveRefusal) {
    super(
      describe(refusal),
      refusal.reason === 'mirror' ? { cause: refusal.cause } : undefined,
    );
  }
}

function describe(refusal: ReceiveRefusal): string {
  switch (refusal.reason) {
    case 'no-person': {
      return 'deepagentsChannel starts a chat only for a person, its owner';
    }
    case 'mirror': {
      return `The mirror refuses chat ${refusal.chatId}: ${Error.isError(refusal.cause) ? refusal.cause.message : String(refusal.cause)}`;
    }
  }
}
