import { createClock } from '@sinonjs/fake-timers';
import { cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { Msw } from '@zukhruf/testing/msw';
import { ClockProvider } from '@zukhruf/ui';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';

import {
  AgentProvider,
  CompactMessages,
  GenaiMessagesProvider,
  TurnRefusedError,
  ZukhrufChatTransport,
  clearPrefill,
  useAgent,
  useAgentMessages,
  writePrefill,
} from '@deepagents/react-genai';

const msw = new Msw();
const sessions = new URL('/sessions', location.href).href;
const capabilities = {
  chat: { href: sessions },
  history: { href: '/zukhruf/v1/history' },
  events: { href: '/zukhruf/v1/events' },
};
const sessionNotFound = {
  cause: {
    code: 'zukhruf/session-not-found',
    detail: 'No session chat-1 on this host',
  },
  error: 'Session not found',
};

function Chat({ children }: { children?: (error: Error) => ReactNode }) {
  const { submit } = useAgent();
  const { messages, status, error, regenerate } = useAgentMessages();
  return (
    <>
      <button
        type="button"
        onClick={() => void submit({ prompt: 'Hi', persistedPrompt: 'Hi' })}
      >
        Ask
      </button>
      <CompactMessages.Root messages={messages} status={status}>
        <CompactMessages.Error error={error} onRetry={() => void regenerate()}>
          {children}
        </CompactMessages.Error>
      </CompactMessages.Root>
    </>
  );
}

function renderChat(chat: ReactNode) {
  return render(
    <ClockProvider clock={createClock()}>
      <AgentProvider
        chatId="chat-1"
        transport={new ZukhrufChatTransport({ capabilities })}
        onResetChat={() => {}}
      >
        {chat}
      </AgentProvider>
    </ClockProvider>,
  );
}

function visibleText() {
  return document.body.textContent ?? '';
}

describe('CompactMessages.Error', () => {
  it("shows a readable sentence without the retry button, not the JSON body, when the host refuses a prefill's turn with 404 (#6509)", async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    await using _ = msw.intercept(
      http.post(`${sessions}/chat-1`, () =>
        HttpResponse.json(sessionNotFound, { status: 404 }),
      ),
    );
    writePrefill({
      prompt: 'Hi',
      persistedPrompt: 'Hi',
      targetChatId: 'chat-1',
    });
    stack.defer(clearPrefill);
    renderChat(<Chat />);

    expect((await screen.findByRole('alert')).textContent).toBe(
      'The message was not sent.',
    );
    expect(visibleText()).not.toMatch(/\{|zukhruf\/|Session not found/);
    expect(screen.queryByRole('button', { name: 'Try Again' })).toBeNull();
  });

  it('shows the Arabic sentence and retry from GenaiMessagesProvider when the host answers 500', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    await using _ = msw.intercept(
      http.post(`${sessions}/chat-1`, () =>
        HttpResponse.json({ error: 'Internal Server Error' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderChat(
      <GenaiMessagesProvider
        locale="ar"
        messages={{
          'chat.error': 'حدث خطأ. حاول مجددًا.',
          'chat.retry': 'حاول مجددًا',
        }}
      >
        <Chat />
      </GenaiMessagesProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Ask' }));

    expect(
      await screen.findByRole('button', { name: 'حاول مجددًا' }),
    ).toBeInTheDocument();
    expect(visibleText()).not.toMatch(/\{|Internal Server Error/);
    expect(screen.getByRole('alert').textContent).toBe('حدث خطأ. حاول مجددًا.');
  });

  it("says the request was rate limited, without the retry button, when the host refuses a prefill's turn with 429 (#6509)", async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    await using _ = msw.intercept(
      http.post(`${sessions}/chat-1`, () =>
        HttpResponse.json({ error: 'Too many requests' }, { status: 429 }),
      ),
    );
    writePrefill({
      prompt: 'Hi',
      persistedPrompt: 'Hi',
      targetChatId: 'chat-1',
    });
    stack.defer(clearPrefill);
    renderChat(<Chat />);

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Too many requests. Wait a moment, then try again.',
    );
    expect(screen.queryByRole('button', { name: 'Try Again' })).toBeNull();
  });

  it("draws what the host renders from a refused prefill's turn in place of the sentence, without the retry button (#6509)", async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    await using _ = msw.intercept(
      http.post(`${sessions}/chat-1`, () =>
        HttpResponse.json(sessionNotFound, { status: 404 }),
      ),
    );
    writePrefill({
      prompt: 'Hi',
      persistedPrompt: 'Hi',
      targetChatId: 'chat-1',
    });
    stack.defer(clearPrefill);
    renderChat(
      <Chat>
        {(error) =>
          TurnRefusedError.isInstance(error) && error.cause.statusCode === 404
            ? 'This conversation has ended.'
            : 'Other failure'
        }
      </Chat>,
    );

    expect((await screen.findByRole('alert')).textContent).toBe(
      'This conversation has ended.',
    );
    expect(screen.queryByRole('button', { name: 'Try Again' })).toBeNull();
  });
});
