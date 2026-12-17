/** A person's message whose id the conversation already sent with other content; nothing was sent. */
export class MessageIdReusedError extends Error {
  readonly chatId: string;
  readonly messageId: string;

  constructor(chatId: string, messageId: string) {
    super(
      `Message ${messageId} of session ${chatId} was already submitted with other content`,
    );
    this.name = 'MessageIdReusedError';
    this.chatId = chatId;
    this.messageId = messageId;
  }
}
