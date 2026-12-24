import { createClock } from '@sinonjs/fake-timers';
import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { Toaster } from '@zukhruf/shadcn';
import { Msw, type MswInterception } from '@zukhruf/testing/msw';
import { ClockProvider } from '@zukhruf/ui';
import type { ChatStatus } from 'ai';
import { HttpResponse, http } from 'msw';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import {
  AgentProvider,
  ChatComposer,
  CompactMessages,
  ZukhrufChatTransport,
  useAgent,
  useAgentMessages,
  useAgentStatus,
} from '@deepagents/react-genai';

import { laterRequestAnswered } from '../../testing/later-request-answered.ts';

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
  const { running } = useAgentStatus();
  const [stopError, setStopError] = useState<Error>();
  return (
    <>
      <output aria-label="status">{status}</output>
      <output aria-label="running">{String(running)}</output>
      {stopError === undefined ? null : <p role="alert">{String(stopError)}</p>}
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
  const listener = (reason: unknown) => {
    reasons.push(reason);
  };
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
    // The alert says the cancel's rejection reached the host.
    await screen.findByRole('alert');
    await laterRequestAnswered(interception);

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
    const answer: PromiseWithResolvers<void> = Promise.withResolvers();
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
      await laterRequestAnswered(interception);

      expect({
        status: status(),
        running: screen.getByLabelText('running').textContent,
        turnPosts: turnPosts(),
      }).toEqual({
        status: 'ready',
        running: 'true',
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
      if (shown !== undefined && shown !== '') toastsShown.push(shown);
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
    await laterRequestAnswered(interception);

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

  it('keeps showing the answer after the server refuses the cancel, and closes the toast after 5 s while the answer still streams (#6373)', async () => {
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
    await vi.waitFor(() =>
      expect(screen.getByText('Thinking it through.')).toBeInTheDocument(),
    );
    // Base UI's 5-second default lifetime ends with the turn still running.
    await vi.waitFor(
      () => expect(toasts().queryByText(stopFailed)).toBeNull(),
      { timeout: 5_500 },
    );

    expect({
      toast: toasts().queryByText(stopFailed),
      messages: within(screen.getByRole('list', { name: 'messages' }))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
      stop: screen.queryByRole('button', { name: 'Stop streaming' }) !== null,
      rejections: rejections.reasons,
    }).toEqual({
      toast: null,
      messages: ['first', 'Thinking it through.'],
      stop: true,
      rejections: [],
    });
  }, 15_000);

  it('closes the refused-Stop toast when the turn ends before its 5 s', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    using rejections = unhandledRejections();
    const turnEnds: PromiseWithResolvers<void> = Promise.withResolvers();
    await using _ = msw.intercept(
      acceptTurns(),
      resumableTurn(turnEnds.promise),
      http.post(`${zukhrufApi}/:sessionId/cancel`, () =>
        HttpResponse.json({ error: 'Internal Server Error' }, { status: 500 }),
      ),
    );
    using held = new DisposableStack();
    held.defer(turnEnds.resolve);

    await stopInComposer();
    expect(await toasts().findByText(stopFailed)).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(screen.getByText('Thinking it through.')).toBeInTheDocument(),
    );

    turnEnds.resolve();

    await vi.waitFor(
      () => expect(toasts().queryByText(stopFailed)).toBeNull(),
      { timeout: 2000 },
    );
    expect({
      messages: within(screen.getByRole('list', { name: 'messages' }))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
      rejections: rejections.reasons,
    }).toEqual({
      messages: ['first', 'Thinking it through. Done.'],
      rejections: [],
    });
  });

  it('shows no toast and no alert once the cancel answers', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const answered: PromiseWithResolvers<void> = Promise.withResolvers();
    await using interception = msw.intercept(
      acceptTurns(),
      turnStreams(),
      http.post(`${zukhrufApi}/:sessionId/cancel`, () => {
        queueMicrotask(answered.resolve);
        return new HttpResponse(null, { status: 204 });
      }),
    );

    await stopInComposer();
    await answered.promise;
    await laterRequestAnswered(interception);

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
    await laterRequestAnswered(interception);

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
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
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
    using held = new DisposableStack();
    held.defer(release.resolve);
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
    await laterRequestAnswered(interception);
    const uploadAborted = uploadSignals[0]?.aborted;
    release.resolve();
    await laterRequestAnswered(interception);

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
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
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
    using held = new DisposableStack();
    held.defer(release.resolve);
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
    await laterRequestAnswered(interception);
    release.resolve();
    await laterRequestAnswered(interception);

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

type StatusSample = { status: ChatStatus; running: boolean };

/** Records `useAgentStatus()` on every render. */
function StatusSamples({ samples }: { samples: StatusSample[] }) {
  const { status, running } = useAgentStatus();
  samples.push({ status, running });
  return null;
}

/** A cancel the server answers with 204 once `answered` resolves. */
function heldCancel(answered: Promise<void>) {
  return http.post(`${zukhrufApi}/:sessionId/cancel`, async () => {
    await answered;
    return new HttpResponse(null, { status: 204 });
  });
}

function AskWithImage() {
  const { submit } = useAgent();
  return (
    <button
      type="button"
      onClick={() =>
        void submit({
          prompt: 'What is in this picture?',
          persistedPrompt: 'What is in this picture?',
          files: [
            new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'photo.png', {
              type: 'image/png',
            }),
          ],
        })
      }
    >
      Ask with image
    </button>
  );
}

function AnswerMessages() {
  const { messages } = useAgentMessages();
  return (
    <CompactMessages.Root messages={messages}>
      {messages.map((message, index) => (
        <CompactMessages.Item key={message.id} message={message} index={index}>
          <section aria-label={`${message.role} ${index}`}>
            {message.role === 'user' ? (
              <CompactMessages.UserBubble />
            ) : (
              <CompactMessages.AssistantContent />
            )}
          </section>
        </CompactMessages.Item>
      ))}
    </CompactMessages.Root>
  );
}

function renderSampledChat(samples: StatusSample[]) {
  const user = userEvent.setup();
  render(
    <AgentProvider
      chatId="11111111-1111-4111-8111-111111111111"
      transport={new ZukhrufChatTransport({ capabilities })}
      onResetChat={() => {}}
    >
      <StatusSamples samples={samples} />
      <Chat />
      <AskWithImage />
      <AnswerMessages />
    </AgentProvider>,
  );
  return user;
}

const cancelAsked = (requests: readonly Request[]) =>
  requests.some((request) => request.url.endsWith('/cancel'));

describe('running holds until the server ends the turn (#6587)', () => {
  it('reads running from Stop until the server answers the cancel, then not', async () => {
    using stack = new DisposableStack();
    const answer: PromiseWithResolvers<void> = Promise.withResolvers();
    stack.defer(cleanup);
    await using interception = msw.intercept(
      acceptTurns(),
      turnStreams(),
      heldCancel(answer.promise),
    );
    using held = new DisposableStack();
    held.defer(answer.resolve);
    const samples: StatusSample[] = [];
    const user = renderSampledChat(samples);
    await user.click(screen.getByRole('button', { name: 'Ask first' }));
    await vi.waitFor(() => expect(status()).toBe('streaming'));

    const stoppedAt = samples.length;
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    await vi.waitFor(() =>
      expect(cancelAsked(interception.requests)).toBe(true),
    );
    await laterRequestAnswered(interception);
    const whileHeld = samples.slice(stoppedAt);
    answer.resolve();
    await vi.waitFor(() =>
      expect(samples.at(-1)).toEqual({ status: 'ready', running: false }),
    );

    expect({
      last: whileHeld.at(-1),
      notRunning: whileHeld.filter((sample) => !sample.running),
    }).toEqual({
      last: { status: 'ready', running: true },
      notRunning: [],
    });
  });

  it('reads running while a question waits in the runner for its image, with no render that reads not running before its turn streams', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    await using interception = msw.intercept(
      acceptTurns(),
      turnStreams(),
      http.post(`${zukhrufApi}/:sessionId/uploads`, async () => {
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
    using held = new DisposableStack();
    held.defer(release.resolve);
    const samples: StatusSample[] = [];
    const user = renderSampledChat(samples);

    const askedAt = samples.length;
    await user.click(screen.getByRole('button', { name: 'Ask with image' }));
    await vi.waitFor(() =>
      expect(
        interception.requests.some((request) =>
          request.url.endsWith('/uploads'),
        ),
      ).toBe(true),
    );
    await laterRequestAnswered(interception);
    const whileUploading = samples.at(-1);
    release.resolve();
    await vi.waitFor(() => expect(status()).toBe('streaming'));
    const asked = samples.slice(askedAt);
    const streamedAt = asked.findIndex(
      (sample) => sample.status === 'streaming',
    );

    expect({
      whileUploading,
      notRunning: asked
        .slice(0, streamedAt)
        .filter((sample) => !sample.running),
    }).toEqual({
      whileUploading: { status: 'ready', running: true },
      notRunning: [],
    });
  });

  it('reads not running once a cancel lost at the network rejects', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    using rejections = unhandledRejections();
    await using interception = msw.intercept(
      acceptTurns(),
      turnStreams(),
      http.post(`${zukhrufApi}/:sessionId/cancel`, () => HttpResponse.error()),
    );
    const samples: StatusSample[] = [];
    const user = renderSampledChat(samples);
    await user.click(screen.getByRole('button', { name: 'Ask first' }));
    await vi.waitFor(() => expect(status()).toBe('streaming'));

    await user.click(screen.getByRole('button', { name: 'Stop' }));
    await screen.findByRole('alert');
    await laterRequestAnswered(interception);

    expect({
      last: samples.at(-1),
      rejections: rejections.reasons,
    }).toEqual({
      last: { status: 'ready', running: false },
      rejections: [],
    });
  });

  it("stops animating the stopped answer's words while the cancel settles", async () => {
    using stack = new DisposableStack();
    const answer: PromiseWithResolvers<void> = Promise.withResolvers();
    stack.defer(cleanup);
    await using interception = msw.intercept(
      acceptTurns(),
      turnStreams(),
      heldCancel(answer.promise),
    );
    using held = new DisposableStack();
    held.defer(answer.resolve);
    const user = renderSampledChat([]);
    await user.click(screen.getByRole('button', { name: 'Ask first' }));
    await vi.waitFor(() =>
      expect(
        screen.getByRole('region', { name: 'assistant 1' }),
      ).toHaveTextContent('Thinking'),
    );
    const animatedWords = () =>
      screen
        .getByRole('region', { name: 'assistant 1' })
        .querySelectorAll('[data-sd-animate]').length;
    const whileStreaming = animatedWords();

    await user.click(screen.getByRole('button', { name: 'Stop' }));
    await vi.waitFor(() =>
      expect(cancelAsked(interception.requests)).toBe(true),
    );
    await laterRequestAnswered(interception);

    expect({
      streamingAnimated: whileStreaming > 0,
      heldAnimated: animatedWords(),
    }).toEqual({ streamingAnimated: true, heldAnimated: 0 });
  });
});

/** Meddit's composer (#6570): it has no queue, so it refuses input while the chat runs. */
function GatedComposerChat() {
  const { submit } = useAgent();
  const { running } = useAgentStatus();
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
        disabled={running}
        onSubmit={({ prompt, persistedPrompt }) =>
          submit({ prompt, persistedPrompt })
        }
      >
        <ChatComposer.Root>
          <ChatComposer.Content>
            <ChatComposer.Editor />
          </ChatComposer.Content>
          <ChatComposer.Toolbar>
            {running ? <ChatComposer.Stop /> : null}
          </ChatComposer.Toolbar>
        </ChatComposer.Root>
      </ChatComposer.Provider>
    </>
  );
}

/** Sends 'first' in the gated composer, presses Stop while it streams, then types 'early' and Enter while the cancel is held. */
async function sendWhileCancelSettles(interception: MswInterception) {
  const user = userEvent.setup();
  render(
    <ClockProvider clock={createClock()}>
      <Toaster>
        <AgentProvider
          chatId="11111111-1111-4111-8111-111111111111"
          transport={new ZukhrufChatTransport({ capabilities })}
          onResetChat={() => {}}
        >
          <GatedComposerChat />
        </AgentProvider>
      </Toaster>
    </ClockProvider>,
  );
  const editor = screen.getByRole('textbox', { name: 'Rich prompt composer' });
  await user.click(editor);
  await user.keyboard('first{Enter}');
  await user.click(
    await screen.findByRole('button', { name: 'Stop streaming' }),
  );
  await vi.waitFor(() => expect(cancelAsked(interception.requests)).toBe(true));
  await laterRequestAnswered(interception);
  await user.click(editor);
  await user.keyboard('early{Enter}');
  await laterRequestAnswered(interception);
  return { user, editor };
}

const turnPostsOf = (requests: readonly Request[]) =>
  requests.filter(
    (request) => request.method === 'POST' && !request.url.endsWith('/cancel'),
  ).length;
const listed = () =>
  within(screen.getByRole('list', { name: 'messages' }))
    .queryAllByRole('listitem')
    .map((item) => item.textContent);

describe('A host composer gated on running (#6587, Meddit #6570)', () => {
  it('refuses input while the cancel settles', async () => {
    using stack = new DisposableStack();
    const answer: PromiseWithResolvers<void> = Promise.withResolvers();
    stack.defer(cleanup);
    await using interception = msw.intercept(
      acceptTurns(),
      turnStreams(),
      heldCancel(answer.promise),
    );
    using held = new DisposableStack();
    held.defer(answer.resolve);

    try {
      const { editor } = await sendWhileCancelSettles(interception);

      expect({
        disabled: editor.getAttribute('aria-disabled'),
        stop: screen.queryByRole('button', { name: 'Stop streaming' }) !== null,
        draft: editor.textContent,
        turnPosts: turnPostsOf(interception.requests),
      }).toEqual({ disabled: 'true', stop: true, draft: '', turnPosts: 1 });
    } finally {
      // Whatever the window let through is sent now, under this test's handlers.
      answer.resolve();
      await vi.waitFor(() =>
        expect(
          screen.queryByRole('button', { name: 'Stop streaming' }),
        ).toBeNull(),
      );
      await laterRequestAnswered(interception);
    }
  });

  it('sends nothing typed in the window, and answers the follow-up sent once the cancel has answered', async () => {
    using stack = new DisposableStack();
    const answer: PromiseWithResolvers<void> = Promise.withResolvers();
    stack.defer(cleanup);
    await using interception = msw.intercept(
      acceptTurns(),
      turnStreams(),
      heldCancel(answer.promise),
    );
    using held = new DisposableStack();
    held.defer(answer.resolve);

    const { user, editor } = await sendWhileCancelSettles(interception);
    answer.resolve();
    await vi.waitFor(() =>
      expect(editor.getAttribute('aria-disabled')).toBe('false'),
    );
    await user.click(editor);
    await user.keyboard('follow up{Enter}');
    await vi.waitFor(() => expect(listed()).toContain('Second answer.'));
    await laterRequestAnswered(interception);

    expect({
      messages: listed(),
      turnPosts: turnPostsOf(interception.requests),
    }).toEqual({
      messages: ['first', 'Thinking', 'follow up', 'Second answer.'],
      turnPosts: 2,
    });
  });
});
