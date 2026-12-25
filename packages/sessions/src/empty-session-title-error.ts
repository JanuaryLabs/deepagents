import { errors } from './error-scope.ts';

/** A session title that is empty once trimmed. */
export class EmptySessionTitleError extends Error {
  override readonly name = 'EmptySessionTitleError';
  static {
    errors.brand(this, 'EmptySessionTitleError');
  }
  readonly chatId: string;

  constructor(chatId: string) {
    super(`chat "${chatId}" cannot take an empty title`);
    this.chatId = chatId;
  }
}
