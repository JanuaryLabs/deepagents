import type { ChatTransport, UIMessage } from 'ai';

import { clearPrefill, readPrefill } from './prefill.ts';
import { TurnRefusedError } from './turn-refused-error.ts';

/** What the server did with a user message's turn. */
export type TurnAdmission =
  | { messageId: string; outcome: 'accepted' | 'unconfirmed' }
  | { messageId: string; outcome: 'refused'; error: TurnRefusedError };

/**
 * The host's transport, reporting what became of each user message it sends:
 * accepted once `sendMessages` resolves with a stream, refused when it throws
 * `TurnRefusedError` (the server stored nothing; the message is withdrawn
 * from the chat, so the error it throws on says so), unconfirmed on any other
 * throw, such as a network error, a 5xx or an abort, after which the server
 * may still hold the turn. The chat's status cannot say this: an abort
 * settles it on `ready` either way, and a stream that fails after acceptance
 * settles it on `error`. An accepted turn that holds the pending prefill's
 * message, its own send, a retry of it or a newer question, clears the
 * prefill.
 */
export function admissionTransport<M extends UIMessage>(
  transport: ChatTransport<M>,
  admit: (admission: TurnAdmission) => void,
): ChatTransport<M> {
  return {
    get resumeStreamIsReplay() {
      return transport.resumeStreamIsReplay;
    },
    close: () => transport.close?.(),
    sendMessages: async (request) => {
      const last = request.messages.at(-1);
      const sent =
        request.trigger === 'submit-message' && last?.role === 'user'
          ? last
          : undefined;
      try {
        const stream = await transport.sendMessages(request);
        const prefill = readPrefill();
        if (
          prefill &&
          request.messages.some((message) => message.id === prefill.messageId)
        ) {
          clearPrefill();
        }
        if (sent) admit({ messageId: sent.id, outcome: 'accepted' });
        return stream;
      } catch (error) {
        if (!sent) throw error;
        if (!TurnRefusedError.isInstance(error)) {
          admit({ messageId: sent.id, outcome: 'unconfirmed' });
          throw error;
        }
        const withdrawn = new TurnRefusedError(error.cause, {
          withdrawn: true,
          uploaded: [],
        });
        admit({ messageId: sent.id, outcome: 'refused', error: withdrawn });
        throw withdrawn;
      }
    },
    reconnectToStream: (request) => transport.reconnectToStream(request),
  };
}
