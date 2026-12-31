import { errors } from '../error-scope.ts';

export type RegenerateRefusal =
  | { readonly reason: 'no-turn' }
  | { readonly reason: 'in-progress'; readonly turnId: string }
  | { readonly reason: 'superseded'; readonly turnId: string }
  | { readonly reason: 'no-message'; readonly turnId: string };

/** The conversation has no settled answer to regenerate; nothing was marked or superseded. */
export class RegenerateRefusedError extends Error {
  override readonly name = 'RegenerateRefusedError';
  static {
    errors.brand(this, 'RegenerateRefusedError');
  }
  readonly chatId: string;
  readonly detail: RegenerateRefusal;

  constructor(chatId: string, detail: RegenerateRefusal) {
    super(describe(chatId, detail));
    this.chatId = chatId;
    this.detail = detail;
  }
}

function describe(chatId: string, detail: RegenerateRefusal): string {
  switch (detail.reason) {
    case 'no-turn': {
      return `Chat ${chatId} has no turn to regenerate.`;
    }
    case 'in-progress': {
      return `Turn ${detail.turnId} of chat ${chatId} is still running; regenerate it once it settles.`;
    }
    case 'superseded': {
      return `Turn ${detail.turnId} of chat ${chatId} is already regenerated; its new answer is on its way.`;
    }
    case 'no-message': {
      return `Turn ${detail.turnId} of chat ${chatId} holds no message of a person to send again.`;
    }
  }
}
