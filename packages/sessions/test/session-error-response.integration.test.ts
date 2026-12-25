import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as sessions from '@deepagents/sessions';

/** A second load of the built entry, as another bundle's own copy of the package. */
function secondCopy(): Promise<typeof sessions> {
  return import(`${import.meta.resolve('@deepagents/sessions')}?copy`);
}

test('an error of another copy of the package gets the response of its class', async () => {
  const copy = await secondCopy();

  const responses = [
    new copy.ConversationNotFoundError('chat-1'),
    new copy.TurnNotFoundError('turn-1'),
    new copy.ConversationArchivedError('chat-1'),
    new copy.ConversationNotArchivedError('chat-1'),
    new copy.EmptySessionTitleError('chat-1'),
  ].map((error) => sessions.sessionErrorResponse(error, 'chat-1'));

  assert.notStrictEqual(
    copy.ConversationNotFoundError,
    sessions.ConversationNotFoundError,
  );
  assert.deepStrictEqual(responses, [
    {
      status: 404,
      body: {
        cause: {
          code: 'zukhruf/session-not-found',
          detail: 'Session chat-1 does not exist',
        },
        error: 'Session not found',
      },
    },
    {
      status: 404,
      body: {
        cause: {
          code: 'zukhruf/session-turn-not-found',
          detail: 'Turn turn-1 does not exist in session chat-1',
        },
        error: 'Session turn not found',
      },
    },
    {
      status: 409,
      body: {
        cause: {
          code: 'zukhruf/session-archived',
          detail: 'Session chat-1 is archived; unarchive it first',
        },
        error: 'Session is archived',
      },
    },
    {
      status: 409,
      body: {
        cause: {
          code: 'zukhruf/session-not-archived',
          detail: 'Session chat-1 is not archived',
        },
        error: 'Session is not archived',
      },
    },
    {
      status: 400,
      body: {
        cause: {
          code: 'zukhruf/session-title-empty',
          detail: 'Session chat-1 cannot take an empty title',
        },
        error: 'Session title is empty',
      },
    },
  ]);
});

test('an error of another copy of the package is an instance of its own class only', async () => {
  const copy = await secondCopy();

  const error = new copy.ConversationNotFoundError('chat-1');

  assert.deepStrictEqual(
    {
      conversationNotFound: error instanceof sessions.ConversationNotFoundError,
      turnNotFound: error instanceof sessions.TurnNotFoundError,
    },
    { conversationNotFound: true, turnNotFound: false },
  );
});

test('a foreign error with the name of a session error gets no response', () => {
  const error = new Error('chat "chat-1" does not exist');
  error.name = 'ConversationNotFoundError';

  assert.strictEqual(sessions.sessionErrorResponse(error, 'chat-1'), undefined);
});
