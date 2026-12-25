import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { InMemoryContextStore } from '@deepagents/context';
import { SessionTitleWarning, SessionTitles } from '@deepagents/sessions';

test('a title call that fails warns with the exported SessionTitleWarning', async () => {
  const failure = new Error('the title model is down');
  const warned = Promise.withResolvers<Error>();
  const record = (warning: Error) => {
    if (warning.cause === failure) warned.resolve(warning);
  };
  process.on('warning', record);
  try {
    await using titles = new SessionTitles({
      store: new InMemoryContextStore(),
      publish: () => Promise.resolve(),
    });
    titles.start(
      { chatId: 'chat-1', userId: 'user-1' },
      {
        model: new MockLanguageModelV4({
          doGenerate: () => Promise.reject(failure),
        }),
        text: 'How do I renew my passport?',
        providerOptions: undefined,
        telemetry: undefined,
      },
    );

    const warning = await warned.promise;

    assert.ok(warning instanceof SessionTitleWarning);
    assert.deepStrictEqual(
      {
        name: warning.name,
        code: warning.code,
        detail: warning.detail,
        message: warning.message,
      },
      {
        name: 'SessionTitleWarning',
        code: 'DEEPAGENTS_ZUKHRUF_SESSION_TITLE_FAILED',
        detail: 'chat: chat-1',
        message:
          'Titling a session failed, so it stays untitled until its next turn: the title model is down',
      },
    );
  } finally {
    process.off('warning', record);
  }
});
