import type {
  ConversationArchivedError,
  ConversationNotArchivedError,
} from './conversation-archived-error.ts';
import type { ConversationNotFoundError } from './conversation-not-found-error.ts';
import type { EmptySessionTitleError } from './empty-session-title-error.ts';
import type { TurnNotFoundError } from './turn-not-found-error.ts';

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
 * class, so `instanceof` fails across bundles; the class's literal `name` is
 * what survives, and it is what this matches.
 */
export function sessionErrorResponse(
  error: unknown,
  sessionId: string | undefined,
): SessionErrorResponse | undefined {
  if (
    isNamedError<ConversationNotFoundError>(error, 'ConversationNotFoundError')
  )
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
  if (isNamedError<TurnNotFoundError>(error, 'TurnNotFoundError')) {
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
  if (
    isNamedError<ConversationArchivedError>(error, 'ConversationArchivedError')
  )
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
  if (
    isNamedError<ConversationNotArchivedError>(
      error,
      'ConversationNotArchivedError',
    )
  )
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
  if (isNamedError<EmptySessionTitleError>(error, 'EmptySessionTitleError'))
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

/** Copy of @deepagents/agent `src/is-named-error.ts`, which sessions cannot import; mirror a fix in both. */
function isNamedError<NamedError extends Error>(
  error: unknown,
  name: NamedError['name'],
): error is NamedError {
  return Error.isError(error) && error.name === name;
}
