import { errors } from '../error-scope.ts';

/** A person's message whose id the conversation already sent with other content; nothing was sent. */
export class MessageIdReusedError extends Error {
  override readonly name = 'MessageIdReusedError';
  static {
    errors.brand(this, 'MessageIdReusedError');
  }
  readonly chatId: string;
  readonly messageId: string;

  constructor(chatId: string, messageId: string) {
    super(
      `Message ${messageId} of session ${chatId} was already submitted with other content`,
    );
    this.chatId = chatId;
    this.messageId = messageId;
  }
}
