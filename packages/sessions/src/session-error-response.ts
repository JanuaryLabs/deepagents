import {
  ConversationArchivedError,
  ConversationNotArchivedError,
} from './conversation-archived-error.ts';
import { ConversationNotFoundError } from './conversation-not-found-error.ts';
import { EmptySessionTitleError } from './empty-session-title-error.ts';
import { TurnNotFoundError } from './turn-not-found-error.ts';

export interface SessionErrorResponse {
  readonly status: 400 | 404 | 409;
  readonly body: {
    readonly cause: { readonly code: string; readonly detail: string };
    readonly error: string;
  };
}

/**
 * The response a session route answers for one of this package's errors, or
 * `undefined` for any other error. A bundle can carry its own copy of an error
 * class; the brand of the class makes `instanceof` recognize an error of any copy.
 */
export function sessionErrorResponse(
  error: unknown,
  sessionId: string | undefined,
): SessionErrorResponse | undefined {
  if (error instanceof ConversationNotFoundError)
    return {
      status: 404,
      body: {
        cause: {
          code: 'zukhruf/session-not-found',
          detail: `Session ${error.chatId} does not exist`,
        },
        error: 'Session not found',
      },
    };
  if (error instanceof TurnNotFoundError) {
    const place = sessionId === undefined ? '' : ` in session ${sessionId}`;
    return {
      status: 404,
      body: {
        cause: {
          code: 'zukhruf/session-turn-not-found',
          detail: `Turn ${error.turnId} does not exist${place}`,
        },
        error: 'Session turn not found',
      },
    };
  }
  if (error instanceof ConversationArchivedError)
    return {
      status: 409,
      body: {
        cause: {
          code: 'zukhruf/session-archived',
          detail: `Session ${error.chatId} is archived; unarchive it first`,
        },
        error: 'Session is archived',
      },
    };
  if (error instanceof ConversationNotArchivedError)
    return {
      status: 409,
      body: {
        cause: {
          code: 'zukhruf/session-not-archived',
          detail: `Session ${error.chatId} is not archived`,
        },
        error: 'Session is not archived',
      },
    };
  if (error instanceof EmptySessionTitleError)
    return {
      status: 400,
      body: {
        cause: {
          code: 'zukhruf/session-title-empty',
          detail: `Session ${error.chatId} cannot take an empty title`,
        },
        error: 'Session title is empty',
      },
    };
  return undefined;
}
