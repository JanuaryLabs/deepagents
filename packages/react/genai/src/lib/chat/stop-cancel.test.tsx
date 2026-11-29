import { createClock } from '@sinonjs/fake-timers';
import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { Toaster } from '@zukhruf/shadcn';
import { Msw } from '@zukhruf/testing/msw';
import { ClockProvider } from '@zukhruf/ui';
import { HttpResponse, http } from 'msw';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import {
  AgentProvider,
  ChatComposer,
  ZukhrufChatTransport,
  useAgent,
  useAgentMessages,
  useAgentStatus,
} from '@deepagents/react-genai';

const msw = new Msw();
const zukhrufApi = new URL('/zukhruf/v1/session', location.href).href;
const capabilities = {
  chat: { href: zukhrufApi },
  history: { href: '/zukhruf/v1/history' },
  events: { href: '/zukhruf/v1/events' },
};
const sse = {
  'content-type': 'text/event-stream',
  'x-vercel-ai-ui-message-stream': 'v1',
};

function frames(chunks: readonly object[]) {
  return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('');
}

/** The first turn streams one delta and stays open; every later turn answers 'Second answer.' */
function turnStreams() {
  let turns = 0;
  return http.get(`${zukhrufApi}/:sessionId/stream`, ({ request }) => {
    turns += 1;
    if (turns > 1) {
      return new HttpResponse(
        frames([
          { type: 'start' },
          { type: 'text-start', id: 't2' },
          { type: 'text-delta', id: 't2', delta: 'Second answer.' },
          { type: 'text-end', id: 't2' },
          { type: 'finish' },
        ]) + 'data: [DONE]\n\n',
        { headers: sse },
      );
    }
    const encoder = new TextEncoder();
    return new HttpResponse(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              frames([
                { type: 'start' },
                { type: 'text-start', id: 't1' },
                { type: 'text-delta', id: 't1', delta: 'Thinking' },
              ]),
            ),
          );
          request.signal.addEventListener('abort', () => controller.close(), {
            once: true,
          });
        },
      }),
      { headers: sse },
    );
  });
}

/**
 * A turn the server keeps running: its stream sends 'Thinking' and stays open.
 * A reconnect replays the turn from its start, as Zukhruf's stream route does,
 * and goes on to its end once `ends` resolves.
 */
function resumableTurn(ends: Promise<void>) {
  let streams = 0;
  return http.get(`${zukhrufApi}/:sessionId/stream`, ({ request }) => {
    streams += 1;
    const replay = streams > 1;
    const encoder = new TextEncoder();
    const send = (
      controller: ReadableStreamDefaultController<Uint8Array>,
      chunks: readonly object[],
    ) => controller.enqueue(encoder.encode(frames(chunks)));
    return new HttpResponse(
      new ReadableStream<Uint8Array>({
        start(controller) {
          send(controller, [
            { type: 'start', messageId: 'answer-1' },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'Thinking' },
            ...(replay
              ? [{ type: 'text-delta', id: 't1', delta: ' it through.' }]
              : []),
          ]);
          if (!replay) {
            request.signal.addEventListener('abort', () => controller.close(), {
              once: true,
            });
            return;
          }
          void ends.then(() => {
            send(controller, [
              { type: 'text-delta', id: 't1', delta: ' Done.' },
              { type: 'text-end', id: 't1' },
              { type: 'finish' },
            ]);
            controller.close();
          });
        },
      }),
      { headers: sse },
    );
  });
}

function acceptTurns() {
  let turn = 0;
  return http.post(`${zukhrufApi}/:sessionId`, ({ params }) => {
    turn += 1;
    return HttpResponse.json(
      { ok: true, sessionId: params.sessionId, turnId: `turn-${turn}` },
      { status: 202 },
    );
  });
}

function Chat() {
  const { submit, stop } = useAgent();
  const { status, messages } = useAgentMessages();
  const [stopError, setStopError] = useState<unknown>();
  return (
    <>
      <output aria-label="status">{status}</output>
      {stopError ? <p role="alert">{String(stopError)}</p> : null}
      <ol aria-label="messages">
        {messages.map((message) => (
          <li key={message.id}>
            {message.parts
              .map((part) => (part.type === 'text' ? part.text : ''))
              .join('')}
          </li>
        ))}
      </ol>
      <button
        type="button"
        onClick={() =>
          void submit({ prompt: 'first', persistedPrompt: 'first' })
        }
      >
        Ask first
      </button>
      <button
        type="button"
        onClick={() =>
          void submit({ prompt: 'second', persistedPrompt: 'second' })
        }
      >
        Ask second
      </button>
      <button
        type="button"
        onClick={() => void Promise.resolve(stop()).catch(setStopError)}
      >
        Stop
      </button>
    </>
  );
}

function renderChat() {
  render(
    <AgentProvider
      chatId="11111111-1111-4111-8111-111111111111"
      transport={new ZukhrufChatTransport({ capabilities })}
      onResetChat={() => {}}
    >
      <Chat />
    </AgentProvider>,
  );
}

const status = () => screen.getByLabelText('status').textContent;

/** Starts a turn whose stream stays open and presses Stop while it streams. */
async function stopStreamingTurn() {
  const user = userEvent.setup();
  renderChat();
  await user.click(screen.getByRole('button', { name: 'Ask first' }));
  await vi.waitFor(() => expect(status()).toBe('streaming'));
  await user.click(screen.getByRole('button', { name: 'Stop' }));
  return user;
}

/** Records every unhandled rejection the process sees until disposed. */
function unhandledRejections() {
  const reasons: unknown[] = [];
  const listener = (reason: unknown) => reasons.push(reason);
  process.on('unhandledRejection', listener);
  return {
    reasons,
    [Symbol.dispose]: () => process.off('unhandledRejection', listener),
  };
}

describe('Stop on a streaming Zukhruf turn whose cancel fails (#6222)', () => {
  it('leaves no unhandled rejection when the cancel fails at the network', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    using rejections = unhandledRejections();
    await using interception = msw.intercept(
      acceptTurns(),
      turnStreams(),
      http.post(`${zukhrufApi}/:sessionId/cancel`, () => HttpResponse.error()),
    );

    await stopStreamingTurn();
    await vi.waitFor(() =>
      expect(
        interception.requests.some((request) =>
          request.url.endsWith('/cancel'),
        ),
      ).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(rejections.reasons.map(String)).toEqual([]);
  });

  it('tells the user the turn may still run when the cancel answers 500', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    using rejections = unhandledRejections();
    await using _ = msw.intercept(
      acceptTurns(),
      turnStreams(),
      http.post(`${zukhrufApi}/:sessionId/cancel`, () =>
        HttpResponse.json({ error: 'Internal Server Error' }, { status: 500 }),
      ),
    );

    await stopStreamingTurn();

    expect({
      rejections: rejections.reasons.length,
      status: status(),
    }).toEqual({ rejections: 0, status: 'ready' });
    expect(await screen.findByRole('alert', {}, { timeout: 500 })).toBeTruthy();
  });

  it('tells the user the turn may still run when the cancel fails at the network', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    using _rejections = unhandledRejections();
    await using _ = msw.intercept(
      acceptTurns(),
      turnStreams(),
      http.post(`${zukhrufApi}/:sessionId/cancel`, () => HttpResponse.error()),
    );

    await stopStreamingTurn();

    expect(await screen.findByRole('alert', {}, { timeout: 500 })).toBeTruthy();
  });

  it('sends a question asked after Stop only once the cancel has answered', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const answer = Promise.withResolvers<void>();
    await using interception = msw.intercept(
      acceptTurns(),
      turnStreams(),
      http.post(`${zukhrufApi}/:sessionId/cancel`, async () => {
        await answer.promise;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const turnPosts = () =>
      interception.requests.filter(
        (request) =>
          request.method === 'POST' && !request.url.endsWith('/cancel'),
      ).length;

    try {
      const user = await stopStreamingTurn();
      await user.click(screen.getByRole('button', { name: 'Ask second' }));
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect({ status: status(), turnPosts: turnPosts() }).toEqual({
        status: 'ready',
        turnPosts: 1,
      });
    } finally {
      answer.resolve();
    }
    await vi.waitFor(() =>
      expect(screen.getByText('Second answer.')).toBeInTheDocument(),
    );
    expect(turnPosts()).toBe(2);
  });

  it('answers a later question after a failed cancel', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    using _rejections = unhandledRejections();
    await using _ = msw.intercept(
      acceptTurns(),
      turnStreams(),
      http.post(`${zukhrufApi}/:sessionId/cancel`, () => HttpResponse.error()),
    );

    const user = await stopStreamingTurn();
    await vi.waitFor(() => expect(status()).toBe('ready'));
    await user.click(screen.getByRole('button', { name: 'Ask second' }));

    await vi.waitFor(() =>
      expect(screen.getByText('Second answer.')).toBeInTheDocument(),
    );
  });
});

/** A host's chat: its messages, Stop while the answer runs and the composer's alert. */
function ComposerChat() {
  const { submit } = useAgent();
  const { status } = useAgentStatus();
  const { messages } = useAgentMessages();
  return (
    <>
      <ol aria-label="messages">
        {messages.map((message) => (
          <li key={message.id}>
            {message.parts
              .map((part) => (part.type === 'text' ? part.text : ''))
              .join('')}
          </li>
        ))}
      </ol>
      <ChatComposer.Provider
        onSubmit={({ prompt, persistedPrompt }) =>
          submit({ prompt, persistedPrompt })
        }
      >
        <ChatComposer.Root>
          <ChatComposer.Content>
            <ChatComposer.Editor />
            <ChatComposer.Error />
          </ChatComposer.Content>
          <ChatComposer.Toolbar>
            {status === 'submitted' || status === 'streaming' ? (
              <ChatComposer.Stop />
            ) : null}
          </ChatComposer.Toolbar>
        </ChatComposer.Root>
      </ChatComposer.Provider>
    </>
  );
}

async function stopInComposer() {
  const user = userEvent.setup();
  render(
    <ClockProvider clock={createClock()}>
      <Toaster>
        <AgentProvider
          chatId="11111111-1111-4111-8111-111111111111"
          transport={new ZukhrufChatTransport({ capabilities })}
          onResetChat={() => {}}
        >
          <ComposerChat />
        </AgentProvider>
      </Toaster>
    </ClockProvider>,
  );
  await user.click(
    screen.getByRole('textbox', { name: 'Rich prompt composer' }),
  );
  await user.keyboard('first{Enter}');
  await user.click(
    await screen.findByRole('button', { name: 'Stop streaming' }),
  );
  return user;
}

const stopFailed = 'Could not stop the answer. It may still be running.';
/** The host's one @zukhruf/shadcn Toaster: Base UI's viewport, a region named 'Notifications'. */
const toasts = () =>
  within(screen.getByRole('region', { name: 'Notifications' }));

describe('ChatComposer.Stop (#6222, #6291)', () => {
  it('shows a toast, not a composer alert, when the server refuses the cancel', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    using rejections = unhandledRejections();
    await using _ = msw.intercept(
      acceptTurns(),
      resumableTurn(new Promise(() => {})),
      http.post(`${zukhrufApi}/:sessionId/cancel`, () =>
        HttpResponse.json({ error: 'Internal Server Error' }, { status: 500 }),
      ),
    );

    await stopInComposer();

    expect(await toasts().findByText(stopFailed)).toBeInTheDocument();
    expect({
      alert: screen.queryByRole('alert'),
      rejections: rejections.reasons,
    }).toEqual({ alert: null, rejections: [] });
  });

  it('shows neither a toast nor an alert, and does not reconnect, when the cancel fails at the network', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    using rejections = unhandledRejections();
    await using interception = msw.intercept(
      acceptTurns(),
      turnStreams(),
      http.post(`${zukhrufApi}/:sessionId/cancel`, () => HttpResponse.error()),
    );
    const toastsShown: string[] = [];
    const observer = new MutationObserver(() => {
      const shown = document.querySelector('[data-slot="toast"]')?.textContent;
      if (shown) toastsShown.push(shown);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    stack.defer(() => observer.disconnect());

    await stopInComposer();
    await vi.waitFor(() =>
      expect(
        interception.requests.some((request) =>
          request.url.endsWith('/cancel'),
        ),
      ).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect({
      toastsShown,
      alert: screen.queryByRole('alert'),
      rejections: rejections.reasons,
      streamReads: interception.requests.filter((request) =>
        request.url.endsWith('/stream'),
      ).length,
    }).toEqual({
      toastsShown: [],
      alert: null,
      rejections: [],
      streamReads: 1,
    });
  });

  it('keeps showing the answer and the toast after the server refuses the cancel, and closes the toast when the turn ends', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    using rejections = unhandledRejections();
    const turnEnds = Promise.withResolvers<void>();
    stack.defer(turnEnds.resolve);
    await using _ = msw.intercept(
      acceptTurns(),
      resumableTurn(turnEnds.promise),
      http.post(`${zukhrufApi}/:sessionId/cancel`, () =>
        HttpResponse.json({ error: 'Internal Server Error' }, { status: 500 }),
      ),
    );

    await stopInComposer();
    await vi.waitFor(() =>
      expect(screen.getByText('Thinking it through.')).toBeInTheDocument(),
    );
    // Past Base UI's 5-second default lifetime.
    await new Promise((resolve) => setTimeout(resolve, 5500));
    expect(toasts().queryByText(stopFailed)).toBeInTheDocument();

    turnEnds.resolve();

    await vi.waitFor(() => expect(toasts().queryByText(stopFailed)).toBeNull());
    expect({
      messages: within(screen.getByRole('list', { name: 'messages' }))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
      rejections: rejections.reasons,
    }).toEqual({
      messages: ['first', 'Thinking it through. Done.'],
      rejections: [],
    });
  }, 15_000);

  it('shows no toast and no alert once the cancel answers', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const answered = Promise.withResolvers<void>();
    await using _ = msw.intercept(
      acceptTurns(),
      turnStreams(),
      http.post(`${zukhrufApi}/:sessionId/cancel`, () => {
        queueMicrotask(answered.resolve);
        return new HttpResponse(null, { status: 204 });
      }),
    );

    await stopInComposer();
    await answered.promise;
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect({
      toast: toasts().queryByText(stopFailed),
      alert: screen.queryByRole('alert'),
    }).toEqual({ toast: null, alert: null });
  });
});

describe('Leaving a streaming chat (#6222)', () => {
  it('lets its turn run on: unmounting sends no cancel', async () => {
    const user = userEvent.setup();
    await using interception = msw.intercept(
      acceptTurns(),
      turnStreams(),
      http.post(
        `${zukhrufApi}/:sessionId/cancel`,
        () => new HttpResponse(null, { status: 204 }),
      ),
    );
    const view = render(
      <AgentProvider
        chatId="11111111-1111-4111-8111-111111111111"
        transport={new ZukhrufChatTransport({ capabilities })}
        onResetChat={() => {}}
      >
        <Chat />
      </AgentProvider>,
    );
    try {
      await user.click(screen.getByRole('button', { name: 'Ask first' }));
      await vi.waitFor(() => expect(status()).toBe('streaming'));
    } finally {
      view.unmount();
    }
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(
      interception.requests.filter((request) =>
        request.url.endsWith('/cancel'),
      ),
    ).toEqual([]);
  });
});

/** A host's chat whose composer sends its images with the question. */
function ImageComposerChat() {
  const { submit } = useAgent();
  const { status } = useAgentStatus();
  return (
    <ChatComposer.Provider
      onSubmit={({ prompt, persistedPrompt, files }) =>
        submit({ prompt, persistedPrompt, files })
      }
    >
      <ChatComposer.Root>
        <ChatComposer.Content>
          <ChatComposer.Attachments />
          <ChatComposer.Editor />
          <ChatComposer.Error />
        </ChatComposer.Content>
        <ChatComposer.Toolbar>
          <ChatComposer.AttachFiles />
          {status === 'submitted' || status === 'streaming' ? (
            <ChatComposer.Stop />
          ) : null}
        </ChatComposer.Toolbar>
      </ChatComposer.Root>
    </ChatComposer.Provider>
  );
}

describe('Stop while a follow-up image uploads (#6389)', () => {
  it('aborts the upload, sends no follow-up and gives its text and image back to the composer with no error', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    using rejections = unhandledRejections();
    const release = Promise.withResolvers<void>();
    stack.defer(release.resolve);
    const uploadSignals: AbortSignal[] = [];
    await using interception = msw.intercept(
      acceptTurns(),
      turnStreams(),
      http.post(
        `${zukhrufApi}/:sessionId/cancel`,
        () => new HttpResponse(null, { status: 204 }),
      ),
      http.post(`${zukhrufApi}/:sessionId/uploads`, async ({ request }) => {
        uploadSignals.push(request.signal);
        await release.promise;
        return HttpResponse.json(
          {
            path: '/workspace/uploads/photo.png',
            name: 'photo.png',
            mediaType: 'image/png',
            size: 4,
            url: 'https://files.example/photo.png',
          },
          { status: 201 },
        );
      }),
    );
    const turnPosts = () =>
      interception.requests.filter(
        (request) =>
          request.method === 'POST' &&
          !request.url.endsWith('/cancel') &&
          !request.url.endsWith('/uploads'),
      ).length;
    const user = userEvent.setup();
    render(
      <ClockProvider clock={createClock()}>
        <Toaster>
          <AgentProvider
            chatId="11111111-1111-4111-8111-111111111111"
            transport={new ZukhrufChatTransport({ capabilities })}
            onResetChat={() => {}}
          >
            <ImageComposerChat />
          </AgentProvider>
        </Toaster>
      </ClockProvider>,
    );
    const editor = screen.getByRole('textbox', {
      name: 'Rich prompt composer',
    });
    await user.click(editor);
    await user.keyboard('first{Enter}');
    const stop = await screen.findByRole('button', { name: 'Stop streaming' });
    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'photo.png', {
        type: 'image/png',
      }),
    );
    await user.click(editor);
    await user.keyboard('What is in this picture?{Enter}');
    await vi.waitFor(() => expect(uploadSignals).toHaveLength(1));

    await user.click(stop);
    await vi.waitFor(() =>
      expect(
        interception.requests.some((request) =>
          request.url.endsWith('/cancel'),
        ),
      ).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    const uploadAborted = uploadSignals[0]?.aborted;
    release.resolve();
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect({
      uploadAborted,
      draft: editor.textContent,
      turnPosts: turnPosts(),
      image:
        screen.queryByRole('button', { name: 'Remove [Image #1]' }) !== null,
      alert: screen.queryByRole('alert'),
      rejections: rejections.reasons,
    }).toEqual({
      uploadAborted: true,
      draft: '[Image #1] What is in this picture?',
      turnPosts: 1,
      image: true,
      alert: null,
      rejections: [],
    });
  });

  it('gives back only the latest unsent follow-up, the text typed while the image uploads, and sends neither; the image follow-up is lost until the queue keeps it (#6470, #6527)', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    using rejections = unhandledRejections();
    const release = Promise.withResolvers<void>();
    stack.defer(release.resolve);
    const uploadSignals: AbortSignal[] = [];
    await using interception = msw.intercept(
      acceptTurns(),
      turnStreams(),
      http.post(
        `${zukhrufApi}/:sessionId/cancel`,
        () => new HttpResponse(null, { status: 204 }),
      ),
      http.post(`${zukhrufApi}/:sessionId/uploads`, async ({ request }) => {
        uploadSignals.push(request.signal);
        await release.promise;
        return HttpResponse.json(
          {
            path: '/workspace/uploads/photo.png',
            name: 'photo.png',
            mediaType: 'image/png',
            size: 4,
            url: 'https://files.example/photo.png',
          },
          { status: 201 },
        );
      }),
    );
    const turnPosts = () =>
      interception.requests.filter(
        (request) =>
          request.method === 'POST' &&
          !request.url.endsWith('/cancel') &&
          !request.url.endsWith('/uploads'),
      ).length;
    const user = userEvent.setup();
    render(
      <ClockProvider clock={createClock()}>
        <Toaster>
          <AgentProvider
            chatId="11111111-1111-4111-8111-111111111111"
            transport={new ZukhrufChatTransport({ capabilities })}
            onResetChat={() => {}}
          >
            <ImageComposerChat />
          </AgentProvider>
        </Toaster>
      </ClockProvider>,
    );
    const editor = screen.getByRole('textbox', {
      name: 'Rich prompt composer',
    });
    await user.click(editor);
    await user.keyboard('first{Enter}');
    const stop = await screen.findByRole('button', { name: 'Stop streaming' });
    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'photo.png', {
        type: 'image/png',
      }),
    );
    await user.click(editor);
    await user.keyboard('What is in this picture?{Enter}');
    await vi.waitFor(() => expect(uploadSignals).toHaveLength(1));
    await user.keyboard('And its colours?{Enter}');

    await user.click(stop);
    await vi.waitFor(() =>
      expect(
        interception.requests.some((request) =>
          request.url.endsWith('/cancel'),
        ),
      ).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    release.resolve();
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect({
      paragraphs: Array.from(
        editor.querySelectorAll('p'),
        (p) => p.textContent,
      ),
      turnPosts: turnPosts(),
      image:
        screen.queryByRole('button', { name: 'Remove [Image #1]' }) !== null,
      alert: screen.queryByRole('alert'),
      rejections: rejections.reasons,
    }).toEqual({
      paragraphs: ['And its colours?'],
      turnPosts: 1,
      image: false,
      alert: null,
      rejections: [],
    });
  });
});
