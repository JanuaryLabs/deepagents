import { createClock } from '@sinonjs/fake-timers';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { Msw } from '@zukhruf/testing/msw';
import { ClockProvider } from '@zukhruf/ui';
import { APICallError } from 'ai';
import { HttpResponse, http } from 'msw';
import { type ReactNode, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  AgentProvider,
  ChatComposer,
  MessagesError,
  TurnRefusedError,
  ZukhrufChatTransport,
  clearPrefill,
  readPrefill,
  useAgent,
  useAgentMessages,
  useAgentStatus,
  useMessageQueue,
  writePrefill,
} from '@deepagents/react-genai';
import { clearStoredDrafts } from '@deepagents/react-input/browser';

import { laterRequestAnswered } from '../../testing/later-request-answered.ts';
import { postedMessage } from '../../testing/posted-message.ts';

const msw = new Msw();
const zukhrufApi = new URL('/zukhruf/v1/session', location.href).href;
const capabilities = {
  chat: { href: zukhrufApi },
  history: { href: '/zukhruf/v1/history' },
  events: { href: '/zukhruf/v1/events' },
};
const chatId = '22222222-2222-4222-8222-222222222222';
const sse = {
  'content-type': 'text/event-stream',
  'x-vercel-ai-ui-message-stream': 'v1',
};
/** http()'s own refusal of a turn whose text it cannot store (#5942). */
const invalidMessage = {
  error: 'Invalid message',
  cause: {
    code: 'api/validation-failed',
    detail: 'The message holds U+0000.',
  },
};
const threadLimit = {
  error: 'Too many running conversations',
  cause: { code: 'zukhruf/agent-thread-limit' },
};

const sendRefused = 'The message was not sent. Edit it and send again.';
const sendRateLimited = 'Too many requests. Wait a moment, then send again.';
const chatRefused = 'The message was not sent.';
const chatRateLimited = 'Too many requests. Wait a moment, then try again.';
const chatError = 'Something went wrong. Try again.';

function frames(chunks: readonly object[]) {
  return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('');
}

function answer(text: string) {
  return new HttpResponse(
    frames([
      { type: 'start' },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: text },
      { type: 'text-end', id: 't1' },
      { type: 'finish' },
    ]) + 'data: [DONE]\n\n',
    { headers: sse },
  );
}

function accepted(sessionId: string) {
  return HttpResponse.json(
    { ok: true, sessionId, turnId: crypto.randomUUID() },
    { status: 202 },
  );
}

/** The text of the user message a POST carried. */
async function postedText(request: Request) {
  const { parts } = await postedMessage(request);
  return parts.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

function Chat({
  composer = true,
  draftKey,
  submitErrorMessage,
  submitted,
}: {
  composer?: boolean;
  draftKey?: string;
  submitErrorMessage?: (error: Error) => string | undefined;
  submitted?: (outcome: PromiseSettledResult<void>) => void;
}) {
  const { submit } = useAgent();
  const { status } = useAgentStatus();
  const { messages, error, regenerate } = useAgentMessages();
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
      <MessagesError error={error} onRetry={() => void regenerate()} />
      {composer ? (
        <ChatComposer.Provider
          isTaskRunning={status === 'submitted' || status === 'streaming'}
          draftKey={draftKey}
          {...(submitErrorMessage ? { submitErrorMessage } : {})}
          onSubmit={({ prompt, persistedPrompt, files, uploadedFiles }) => {
            const sent = submit({
              prompt,
              persistedPrompt,
              files,
              uploadedFiles,
            });
            void Promise.allSettled([sent]).then(([outcome]) =>
              submitted?.(outcome),
            );
            return sent;
          }}
        >
          <section aria-label="composer">
            <ChatComposer.Root>
              <ChatComposer.Content>
                <ChatComposer.Attachments />
                <ChatComposer.Editor />
                <ChatComposer.Error />
              </ChatComposer.Content>
              <ChatComposer.Toolbar>
                <ChatComposer.AttachFiles />
              </ChatComposer.Toolbar>
            </ChatComposer.Root>
          </section>
        </ChatComposer.Provider>
      ) : null}
    </>
  );
}

/** Sends from outside any composer, as the devtool's follow-up chip does. */
function SendOutside({
  submitted,
}: {
  submitted: (outcome: PromiseSettledResult<void>) => void;
}) {
  const { submit } = useAgent();
  return (
    <button
      type="button"
      onClick={() =>
        void Promise.allSettled([
          submit({ prompt: 'chip', persistedPrompt: 'chip' }),
        ]).then(([outcome]) => submitted(outcome))
      }
    >
      Ask chip
    </button>
  );
}

function Regenerate() {
  const { regenerate } = useAgentMessages();
  return (
    <button type="button" onClick={() => void regenerate()}>
      Regenerate
    </button>
  );
}

function renderChat(chat: ReactNode) {
  return render(
    <ClockProvider clock={createClock()}>
      <AgentProvider
        chatId={chatId}
        transport={new ZukhrufChatTransport({ capabilities })}
        onResetChat={() => {}}
      >
        {chat}
      </AgentProvider>
    </ClockProvider>,
  );
}

const prompt = () =>
  screen.getByRole('textbox', { name: 'Rich prompt composer' });
const bubbles = () =>
  Array.from(
    screen.getByRole('list', { name: 'messages' }).querySelectorAll('li'),
    (item) => item.textContent,
  );
const composerAlert = () =>
  within(screen.getByRole('region', { name: 'composer' })).queryByRole('alert')
    ?.textContent ?? null;

/** The `metadata.uploads` of the user message a POST carried. */
async function postedUploads(request: Request) {
  const { metadata } = await postedMessage<{ uploads?: unknown }>(request);
  return metadata?.uploads;
}

const uploadsHref = `${zukhrufApi}/${chatId}/uploads`;
const photoReceipt = {
  path: '/workspace/uploads/photo.png',
  name: 'photo.png',
  mediaType: 'image/png',
  size: 4,
  url: 'https://files.example.test/photo.png',
} as const;
const noteReceipt = {
  path: '/workspace/uploads/note.m4a',
  name: 'note.m4a',
  mediaType: 'audio/mp4',
  size: 6,
  url: 'https://files.example.test/note.m4a',
} as const;
const chartReceipt = {
  path: '/workspace/uploads/chart.png',
  name: 'chart.png',
  mediaType: 'image/png',
  size: 5,
  url: 'https://files.example.test/chart.png',
} as const;
const chartFile = () =>
  new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d])], 'chart.png', {
    type: 'image/png',
  });
const tiles = () =>
  within(screen.getByRole('list', { name: 'Attached files' }))
    .getAllByRole('img')
    .map((tile) => tile.getAttribute('aria-label') ?? tile.getAttribute('alt'));

/** A prefill with a photo and a voice note whose first POST the server refuses, and whose resend it accepts. */
function refusedPrefillWithUploads() {
  const posts: Request[] = [];
  const uploads: Request[] = [];
  const interception = msw.intercept(
    http.post(uploadsHref, ({ request }) => {
      uploads.push(request);
      return HttpResponse.json(chartReceipt);
    }),
    http.post(`${zukhrufApi}/:sessionId`, ({ request, params }) => {
      posts.push(request);
      return posts.length === 1
        ? HttpResponse.json(invalidMessage, { status: 400 })
        : accepted(String(params.sessionId));
    }),
    http.get(`${zukhrufApi}/:sessionId/stream`, () => answer('Compared.')),
  );
  writePrefill({
    prompt: 'compare these',
    persistedPrompt: 'compare these',
    targetChatId: chatId,
    uploads: [photoReceipt, noteReceipt],
  });
  return { interception, posts, uploads };
}

async function ask(text: string) {
  const user = userEvent.setup();
  await user.click(prompt());
  await user.keyboard(`${text}{Enter}`);
  return user;
}

describe('a turn the server refuses before any stream (#6509)', () => {
  it('takes a refused follow-up out of the chat and gives it back to the composer, with no Try again', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    await using _ = msw.intercept(
      http.post(`${zukhrufApi}/:sessionId`, () =>
        HttpResponse.json(invalidMessage, { status: 400 }),
      ),
    );
    renderChat(<Chat />);

    await ask('hello');

    await vi.waitFor(() => expect(composerAlert()).toBe(sendRefused));
    expect({
      bubbles: bubbles(),
      composer: prompt().textContent,
      retry: screen.queryByRole('button', { name: 'Try Again' }),
      alerts: screen.getAllByRole('alert').map((alert) => alert.textContent),
    }).toEqual({
      bubbles: [],
      composer: 'hello',
      retry: null,
      alerts: [sendRefused],
    });
  });

  it('keeps the chat sentence for a refused submit made outside a composer, and takes its message out', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    await using _ = msw.intercept(
      http.post(`${zukhrufApi}/:sessionId`, () =>
        HttpResponse.json(invalidMessage, { status: 400 }),
      ),
    );
    const outcome = Promise.withResolvers<PromiseSettledResult<void>>();
    renderChat(
      <>
        <Chat />
        <SendOutside submitted={outcome.resolve} />
      </>,
    );

    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: 'Ask chip' }));
    const settled = await outcome.promise;

    await vi.waitFor(() => expect(bubbles()).toEqual([]));
    expect({
      submit:
        settled.status === 'rejected' &&
        TurnRefusedError.isInstance(settled.reason),
      alerts: screen.queryAllByRole('alert').map((alert) => alert.textContent),
      composer: prompt().textContent,
      retry: screen.queryByRole('button', { name: 'Try Again' }),
    }).toEqual({
      submit: true,
      alerts: [chatRefused],
      composer: '',
      retry: null,
    });
  });

  it.each([
    { status: 400, body: invalidMessage, sentence: chatRefused },
    { status: 429, body: threadLimit, sentence: chatRateLimited },
  ])(
    'keeps a regenerate refused with $status and its Try again, which sends it again',
    async ({ status, body, sentence }) => {
      using stack = new DisposableStack();
      stack.defer(cleanup);
      let posts = 0;
      await using _ = msw.intercept(
        http.post(`${zukhrufApi}/:sessionId`, ({ params }) => {
          posts += 1;
          return posts === 2
            ? HttpResponse.json(body, { status })
            : accepted(String(params.sessionId));
        }),
        http.get(`${zukhrufApi}/:sessionId/stream`, () =>
          answer(posts === 1 ? 'First answer.' : 'Second answer.'),
        ),
      );
      renderChat(
        <>
          <Chat />
          <Regenerate />
        </>,
      );
      const user = await ask('hello');
      await vi.waitFor(() =>
        expect(bubbles()).toEqual(['hello', 'First answer.']),
      );

      await user.click(screen.getByRole('button', { name: 'Regenerate' }));
      const retry = await screen.findByRole('button', { name: 'Try Again' });
      const refused = {
        bubbles: bubbles(),
        alerts: screen.getAllByRole('alert').map((alert) => alert.textContent),
        composer: prompt().textContent,
      };
      await user.click(retry);

      await vi.waitFor(() =>
        expect(bubbles()).toEqual(['hello', 'Second answer.']),
      );
      expect(refused).toEqual({
        bubbles: ['hello'],
        alerts: [sentence],
        composer: '',
      });
    },
  );

  it('rejects submit with TurnRefusedError whose cause is the APICallError with the status and the server body', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    await using _ = msw.intercept(
      http.post(`${zukhrufApi}/:sessionId`, () =>
        HttpResponse.json(invalidMessage, { status: 400 }),
      ),
    );
    const outcome = Promise.withResolvers<PromiseSettledResult<void>>();
    renderChat(<Chat submitted={outcome.resolve} />);

    await ask('hello');
    const settled = await outcome.promise;

    expect(settled.status).toBe('rejected');
    const reason: unknown =
      settled.status === 'rejected' ? settled.reason : undefined;
    expect(TurnRefusedError.isInstance(reason)).toBe(true);
    const cause = TurnRefusedError.isInstance(reason) ? reason.cause : null;
    expect({
      apiCallError: APICallError.isInstance(cause),
      statusCode: cause?.statusCode,
      body: z.unknown().parse(JSON.parse(cause?.responseBody ?? 'null')),
    }).toEqual({ apiCallError: true, statusCode: 400, body: invalidMessage });
  });

  it('keeps what the user typed after a send the server then refuses, and still says so', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const refuse: PromiseWithResolvers<void> = Promise.withResolvers();
    await using _ = msw.intercept(
      http.post(`${zukhrufApi}/:sessionId`, async () => {
        await refuse.promise;
        return HttpResponse.json(invalidMessage, { status: 400 });
      }),
    );
    using held = new DisposableStack();
    held.defer(refuse.resolve);
    renderChat(<Chat />);

    const user = await ask('hello');
    await user.keyboard('typed meanwhile');
    refuse.resolve();

    await vi.waitFor(() => expect(composerAlert()).toBe(sendRefused));
    expect({ bubbles: bubbles(), composer: prompt().textContent }).toEqual({
      bubbles: [],
      composer: 'typed meanwhile',
    });
  });

  it.each([
    { name: 'a POST lost at the network', reply: () => HttpResponse.error() },
    {
      name: 'a POST answered 500',
      reply: () => HttpResponse.json({ error: 'down' }, { status: 500 }),
    },
  ])(
    'keeps the message with Try again after $name: the server may hold it',
    async ({ reply }) => {
      using stack = new DisposableStack();
      stack.defer(cleanup);
      await using _ = msw.intercept(
        http.post(`${zukhrufApi}/:sessionId`, reply),
      );
      const outcome = Promise.withResolvers<PromiseSettledResult<void>>();
      renderChat(<Chat submitted={outcome.resolve} />);

      await ask('hello');

      expect(
        await screen.findByRole('button', { name: 'Try Again' }),
      ).toBeInTheDocument();
      expect({
        bubbles: bubbles(),
        submit: (await outcome.promise).status,
        composer: prompt().textContent,
        composerAlert: composerAlert(),
        chatAlert: screen.getAllByRole('alert')[0].textContent,
      }).toEqual({
        bubbles: ['hello'],
        submit: 'fulfilled',
        composer: '',
        composerAlert: null,
        chatAlert: chatError,
      });
    },
  );

  it('keeps an accepted turn whose stream answers 404: only the POST can refuse a turn', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    await using _ = msw.intercept(
      http.post(`${zukhrufApi}/:sessionId`, ({ params }) =>
        accepted(String(params.sessionId)),
      ),
      http.get(`${zukhrufApi}/:sessionId/stream`, () =>
        HttpResponse.json({ error: 'No stream' }, { status: 404 }),
      ),
    );
    const outcome = Promise.withResolvers<PromiseSettledResult<void>>();
    renderChat(<Chat submitted={outcome.resolve} />);

    await ask('hello');

    expect(
      await screen.findByRole('button', { name: 'Try Again' }),
    ).toBeInTheDocument();
    expect({
      bubbles: bubbles(),
      submit: (await outcome.promise).status,
    }).toEqual({ bubbles: ['hello'], submit: 'fulfilled' });
  });

  it('clears a refused prefill, does not send it again on a remount, and gives its text to the composer', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    stack.defer(clearPrefill);
    await using interception = msw.intercept(
      http.post(`${zukhrufApi}/:sessionId`, () =>
        HttpResponse.json(invalidMessage, { status: 400 }),
      ),
    );
    writePrefill({
      prompt: 'first question',
      persistedPrompt: 'first question',
      targetChatId: chatId,
    });
    const posts = () =>
      interception.requests.filter((request) => request.method === 'POST')
        .length;

    const first = renderChat(<Chat />);
    await vi.waitFor(() => expect(composerAlert()).toBe(sendRefused));
    expect({
      pending: readPrefill(),
      bubbles: bubbles(),
      composer: prompt().textContent,
      retry: screen.queryByRole('button', { name: 'Try Again' }),
    }).toEqual({
      pending: null,
      bubbles: [],
      composer: 'first question',
      retry: null,
    });
    first.unmount();

    renderChat(<Chat />);
    await laterRequestAnswered(interception);

    expect(posts()).toBe(1);
  });

  it('shows a refused prefill with no composer as the chat error, without Try again', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    stack.defer(clearPrefill);
    await using _ = msw.intercept(
      http.post(`${zukhrufApi}/:sessionId`, () =>
        HttpResponse.json(invalidMessage, { status: 400 }),
      ),
    );
    writePrefill({
      prompt: 'first question',
      persistedPrompt: 'first question',
      targetChatId: chatId,
    });

    renderChat(<Chat composer={false} />);

    await vi.waitFor(() =>
      expect({
        alert: screen.queryByRole('alert')?.textContent,
        bubbles: bubbles(),
        retry: screen.queryByRole('button', { name: 'Try Again' }),
        pending: readPrefill(),
      }).toEqual({
        alert: chatRefused,
        bubbles: [],
        retry: null,
        pending: null,
      }),
    );
  });

  it('gives a queued follow-up the server refuses when its turn comes back to the untouched composer', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const firstEnds: PromiseWithResolvers<void> = Promise.withResolvers();
    let streams = 0;
    await using _ = msw.intercept(
      http.post(`${zukhrufApi}/:sessionId`, async ({ request, params }) =>
        (await postedText(request)) === 'second'
          ? HttpResponse.json(invalidMessage, { status: 400 })
          : accepted(String(params.sessionId)),
      ),
      http.get(`${zukhrufApi}/:sessionId/stream`, async () => {
        streams += 1;
        if (streams === 1) await firstEnds.promise;
        return answer('First answer.');
      }),
    );
    using held = new DisposableStack();
    held.defer(firstEnds.resolve);
    renderChat(<Chat />);

    const user = await ask('first');
    await vi.waitFor(() => expect(streams).toBe(1));
    await user.keyboard('second{Enter}');
    await vi.waitFor(() => expect(prompt().textContent).toBe(''));
    firstEnds.resolve();

    await vi.waitFor(() => expect(composerAlert()).toBe(sendRefused));
    expect({ bubbles: bubbles(), composer: prompt().textContent }).toEqual({
      bubbles: ['first', 'First answer.'],
      composer: 'second',
    });
  });

  it('keeps what the user typed while a queued follow-up waited, when the server refuses it, and still says so', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const firstEnds: PromiseWithResolvers<void> = Promise.withResolvers();
    let streams = 0;
    await using _ = msw.intercept(
      http.post(`${zukhrufApi}/:sessionId`, async ({ request, params }) =>
        (await postedText(request)) === 'second'
          ? HttpResponse.json(invalidMessage, { status: 400 })
          : accepted(String(params.sessionId)),
      ),
      http.get(`${zukhrufApi}/:sessionId/stream`, async () => {
        streams += 1;
        if (streams === 1) await firstEnds.promise;
        return answer('First answer.');
      }),
    );
    using held = new DisposableStack();
    held.defer(firstEnds.resolve);
    renderChat(<Chat />);

    const user = await ask('first');
    await vi.waitFor(() => expect(streams).toBe(1));
    await user.keyboard('second{Enter}');
    await vi.waitFor(() => expect(prompt().textContent).toBe(''));
    await user.keyboard('typed meanwhile');
    firstEnds.resolve();

    await vi.waitFor(() => expect(composerAlert()).toBe(sendRefused));
    expect(prompt().textContent).toBe('typed meanwhile');
  });

  it('gives a turn refused with 429 back with the rate-limit words, and a resend the server accepts streams its answer', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    let posts = 0;
    await using _ = msw.intercept(
      http.post(`${zukhrufApi}/:sessionId`, ({ params }) => {
        posts += 1;
        return posts === 1
          ? HttpResponse.json(threadLimit, { status: 429 })
          : accepted(String(params.sessionId));
      }),
      http.get(`${zukhrufApi}/:sessionId/stream`, () => answer('The answer.')),
    );
    renderChat(<Chat />);

    const user = await ask('hello');
    await vi.waitFor(() => expect(composerAlert()).toBe(sendRateLimited));
    expect(prompt().textContent).toBe('hello');
    await user.keyboard('{Enter}');

    await vi.waitFor(() => expect(bubbles()).toEqual(['hello', 'The answer.']));
    expect(screen.queryAllByRole('alert')).toEqual([]);
  });

  it("shows the host's words for a refused turn from ChatComposer.Provider's submitErrorMessage", async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    await using _ = msw.intercept(
      http.post(`${zukhrufApi}/:sessionId`, () =>
        HttpResponse.json(invalidMessage, { status: 400 }),
      ),
    );
    renderChat(
      <Chat
        submitErrorMessage={(error) =>
          TurnRefusedError.isInstance(error)
            ? 'The question holds characters we cannot read.'
            : undefined
        }
      />,
    );

    await ask('hello');

    await vi.waitFor(() =>
      expect(composerAlert()).toBe(
        'The question holds characters we cannot read.',
      ),
    );
  });

  it("falls back to the catalog's upload words when the host's submitErrorMessage returns undefined", async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const tooLarge = new APICallError({
      message: 'Upload refused with 413',
      url: `${zukhrufApi}/${chatId}/uploads`,
      requestBodyValues: {},
      statusCode: 413,
      responseBody: '{}',
    });
    renderChat(
      <ChatComposer.Provider
        submitErrorMessage={() => undefined}
        onSubmit={() => Promise.reject(tooLarge)}
      >
        <ChatComposer.Root>
          <ChatComposer.Content>
            <ChatComposer.Editor />
            <ChatComposer.Error />
          </ChatComposer.Content>
        </ChatComposer.Root>
      </ChatComposer.Provider>,
    );

    await ask('hello');

    expect((await screen.findByRole('alert')).textContent).toBe(
      'The file is too large to upload.',
    );
  });

  it('gives a refused prefill back with its uploads, and a resend sends the same receipts without uploading again', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    stack.defer(clearPrefill);
    const { interception, posts, uploads } = refusedPrefillWithUploads();
    await using _ = interception;
    renderChat(<Chat />);

    await vi.waitFor(() => expect(composerAlert()).toBe(sendRefused));
    expect({ composer: prompt().textContent, tiles: tiles() }).toEqual({
      composer: 'compare these',
      tiles: ['[Image #1]', '[Audio #2]'],
    });
    const user = userEvent.setup();
    await user.click(prompt());
    await user.keyboard('{Enter}');

    await vi.waitFor(() => expect(posts).toHaveLength(2));
    expect({
      uploads: await postedUploads(posts[1]),
      uploadRequests: uploads.length,
    }).toEqual({ uploads: [photoReceipt, noteReceipt], uploadRequests: 0 });
  });

  it('does not send a restored upload the user removed', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    stack.defer(clearPrefill);
    const { interception, posts } = refusedPrefillWithUploads();
    await using _ = interception;
    renderChat(<Chat />);
    await vi.waitFor(() => expect(composerAlert()).toBe(sendRefused));
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: 'Remove [Image #1]' }));
    await user.click(prompt());
    await user.keyboard('{Enter}');

    await vi.waitFor(() => expect(posts).toHaveLength(2));
    expect(await postedUploads(posts[1])).toEqual([noteReceipt]);
  });

  it('sends restored uploads before a new one, so each marker keeps its receipt', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    stack.defer(clearPrefill);
    const { interception, posts, uploads } = refusedPrefillWithUploads();
    await using _ = interception;
    renderChat(<Chat />);
    await vi.waitFor(() => expect(composerAlert()).toBe(sendRefused));
    const user = userEvent.setup();

    await user.upload(screen.getByLabelText('Attach media files'), chartFile());
    await vi.waitFor(() =>
      expect(prompt().textContent).toContain('[Image #3]'),
    );
    await user.click(prompt());
    await user.keyboard('{Enter}');

    await vi.waitFor(() => expect(posts).toHaveLength(2));
    expect({
      text: await postedText(posts[1]),
      uploads: await postedUploads(posts[1]),
      uploadRequests: uploads.length,
    }).toEqual({
      text: 'compare these[Image #3]',
      uploads: [photoReceipt, noteReceipt, chartReceipt],
      uploadRequests: 1,
    });
  });

  it('gives a refused queued follow-up back with its upload, and its resend does not upload again', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const firstEnds: PromiseWithResolvers<void> = Promise.withResolvers();
    let streams = 0;
    const seconds: Request[] = [];
    const uploads: Request[] = [];
    await using _ = msw.intercept(
      http.post(uploadsHref, ({ request }) => {
        uploads.push(request);
        return HttpResponse.json(chartReceipt);
      }),
      http.post(`${zukhrufApi}/:sessionId`, async ({ request, params }) => {
        if ((await postedText(request)).includes('second')) {
          seconds.push(request);
          if (seconds.length === 1) {
            return HttpResponse.json(invalidMessage, { status: 400 });
          }
        }
        return accepted(String(params.sessionId));
      }),
      http.get(`${zukhrufApi}/:sessionId/stream`, async () => {
        streams += 1;
        if (streams === 1) await firstEnds.promise;
        return answer('First answer.');
      }),
    );
    using held = new DisposableStack();
    held.defer(firstEnds.resolve);
    renderChat(<Chat />);
    const user = await ask('first');
    await vi.waitFor(() => expect(streams).toBe(1));
    await user.upload(screen.getByLabelText('Attach media files'), chartFile());
    await user.click(prompt());
    await user.keyboard('second{Enter}');
    await vi.waitFor(() => expect(prompt().textContent).toBe(''));

    firstEnds.resolve();

    await vi.waitFor(() => expect(composerAlert()).toBe(sendRefused));
    expect({ composer: prompt().textContent, tiles: tiles() }).toEqual({
      composer: 'second',
      tiles: ['[Image #1]'],
    });
    await user.click(prompt());
    await user.keyboard('{Enter}');
    await vi.waitFor(() => expect(seconds).toHaveLength(2));
    expect({
      uploads: await postedUploads(seconds[1]),
      uploadRequests: uploads.length,
    }).toEqual({ uploads: [chartReceipt], uploadRequests: 1 });
  });
});

/** Answers each upload with its receipt, refuses the first `refused` turn POSTs and accepts the rest. */
function refusingTurns(receipts: object[], refused = 1) {
  const posts: Request[] = [];
  const uploads: Request[] = [];
  const interception = msw.intercept(
    http.post(uploadsHref, ({ request }) => {
      uploads.push(request);
      return HttpResponse.json(receipts[uploads.length - 1]);
    }),
    http.post(`${zukhrufApi}/:sessionId`, ({ request, params }) => {
      posts.push(request);
      return posts.length <= refused
        ? HttpResponse.json(invalidMessage, { status: 400 })
        : accepted(String(params.sessionId));
    }),
    http.get(`${zukhrufApi}/:sessionId/stream`, () => answer('Seen.')),
  );
  return { interception, posts, uploads };
}

/** Each attachment tile, and whether it draws the upload's receipt or a local preview. */
const tileSources = () =>
  within(screen.getByRole('list', { name: 'Attached files' }))
    .getAllByRole('img')
    .map((tile) => ({
      name: tile.getAttribute('aria-label') ?? tile.getAttribute('alt'),
      src: tile.getAttribute('src'),
    }));

async function attachChart(user: ReturnType<typeof userEvent.setup>) {
  await user.upload(screen.getByLabelText('Attach media files'), chartFile());
  await vi.waitFor(() => expect(prompt().textContent).toContain('[Image #'));
}

describe('a refused direct send gives back what it uploaded (#6553)', () => {
  it('sends again the receipt a refused direct send uploaded: one upload request in the whole run', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const { interception, posts, uploads } = refusingTurns([
      chartReceipt,
      chartReceipt,
    ]);
    await using _ = interception;
    renderChat(<Chat />);
    const user = userEvent.setup();
    await attachChart(user);
    await user.click(prompt());
    await user.keyboard('look{Enter}');
    await vi.waitFor(() => expect(composerAlert()).toBe(sendRefused));

    await user.click(prompt());
    await user.keyboard(' again{Enter}');

    await vi.waitFor(() => expect(posts).toHaveLength(2));
    expect({
      first: await postedUploads(posts[0]),
      resend: await postedUploads(posts[1]),
      uploadRequests: uploads.length,
    }).toEqual({
      first: [chartReceipt],
      resend: [chartReceipt],
      uploadRequests: 1,
    });
  });

  it('shows the stored file as an uploaded tile before the text, with no image atom left in it', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const { interception } = refusingTurns([chartReceipt]);
    await using _ = interception;
    renderChat(<Chat />);
    const user = userEvent.setup();
    await attachChart(user);
    await user.click(prompt());
    await user.keyboard('look{Enter}');

    await vi.waitFor(() => expect(composerAlert()).toBe(sendRefused));

    expect({
      composer: prompt().textContent.trim(),
      tiles: tileSources(),
    }).toEqual({
      composer: 'look',
      tiles: [{ name: '[Image #1]', src: chartReceipt.url }],
    });
  });

  it('keeps a collapsed paste of a refused direct send, and its resend sends the pasted text with no new upload', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const { interception, posts, uploads } = refusingTurns([
      chartReceipt,
      chartReceipt,
    ]);
    await using _ = interception;
    renderChat(<Chat />);
    const user = userEvent.setup();
    const pasted = 'p'.repeat(1500);
    await attachChart(user);
    await user.click(prompt());
    await user.keyboard('sum ');
    fireEvent.paste(prompt(), {
      clipboardData: {
        files: [],
        getData: (type: string) =>
          type === 'text/plain' || type === 'text' ? pasted : '',
      },
    });
    await user.keyboard('{Enter}');
    await vi.waitFor(() => expect(composerAlert()).toBe(sendRefused));

    await user.click(prompt());
    await user.keyboard('{Enter}');

    await vi.waitFor(() => expect(posts).toHaveLength(2));
    expect({
      resendHoldsPaste: (await postedText(posts[1])).includes(pasted),
      resend: await postedUploads(posts[1]),
      uploadRequests: uploads.length,
    }).toEqual({
      resendHoldsPaste: true,
      resend: [chartReceipt],
      uploadRequests: 1,
    });
  });

  it('does not send a stored file whose tile the user removed, and uploads nothing again', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const { interception, posts, uploads } = refusingTurns([
      chartReceipt,
      chartReceipt,
    ]);
    await using _ = interception;
    renderChat(<Chat />);
    const user = userEvent.setup();
    await attachChart(user);
    await user.click(prompt());
    await user.keyboard('look{Enter}');
    await vi.waitFor(() => expect(composerAlert()).toBe(sendRefused));

    await user.click(screen.getByRole('button', { name: 'Remove [Image #1]' }));
    await user.click(prompt());
    await user.keyboard('{Enter}');

    await vi.waitFor(() => expect(posts).toHaveLength(2));
    expect({
      resend: await postedUploads(posts[1]),
      uploadRequests: uploads.length,
    }).toEqual({ resend: undefined, uploadRequests: 1 });
  });

  it('sends the uploads a refused send already held before the one it stored, with no upload on the resend', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    stack.defer(clearPrefill);
    const { interception, posts, uploads } = refusingTurns(
      [chartReceipt, chartReceipt],
      2,
    );
    await using _ = interception;
    writePrefill({
      prompt: 'compare these',
      persistedPrompt: 'compare these',
      targetChatId: chatId,
      uploads: [photoReceipt, noteReceipt],
    });
    renderChat(<Chat />);
    await vi.waitFor(() => expect(composerAlert()).toBe(sendRefused));
    const user = userEvent.setup();
    await attachChart(user);
    await user.click(prompt());
    await user.keyboard('{Enter}');
    await vi.waitFor(() => expect(posts).toHaveLength(2));
    await vi.waitFor(() => expect(composerAlert()).toBe(sendRefused));
    const restored = tileSources();

    await user.click(prompt());
    await user.keyboard('{Enter}');

    await vi.waitFor(() => expect(posts).toHaveLength(3));
    expect({
      restored,
      resend: await postedUploads(posts[2]),
      uploadRequests: uploads.length,
    }).toEqual({
      restored: [
        { name: '[Image #1]', src: photoReceipt.url },
        { name: '[Audio #2]', src: null },
        { name: '[Image #3]', src: chartReceipt.url },
      ],
      resend: [photoReceipt, noteReceipt, chartReceipt],
      uploadRequests: 1,
    });
  });

  it('keeps the stored file in the stored draft, so a remount shows its tile and the resend uploads nothing again', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const draftKey = `draft-${crypto.randomUUID()}`;
    stack.defer(() => localStorage.removeItem(`composer-draft:v1:${draftKey}`));
    const { interception, posts, uploads } = refusingTurns([
      chartReceipt,
      chartReceipt,
    ]);
    await using _ = interception;
    const first = renderChat(<Chat draftKey={draftKey} />);
    const user = userEvent.setup();
    await attachChart(user);
    await user.click(prompt());
    await user.keyboard('look{Enter}');
    await vi.waitFor(() => expect(composerAlert()).toBe(sendRefused));
    first.unmount();

    renderChat(<Chat draftKey={draftKey} />);

    await vi.waitFor(() => expect(prompt().textContent).toBe('look'));
    expect(tileSources()).toEqual([
      { name: '[Image #1]', src: chartReceipt.url },
    ]);
    await user.click(prompt());
    await user.keyboard('{Enter}');
    await vi.waitFor(() => expect(posts).toHaveLength(2));
    expect({
      resend: await postedUploads(posts[1]),
      uploadRequests: uploads.length,
    }).toEqual({ resend: [chartReceipt], uploadRequests: 1 });
  });

  it('stores the uploaded file for a composer that left before the refusal came, so it comes back with no new upload', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const draftKey = `draft-${crypto.randomUUID()}`;
    stack.defer(() => localStorage.removeItem(`composer-draft:v1:${draftKey}`));
    const answerFirst: PromiseWithResolvers<void> = Promise.withResolvers();
    const posts: Request[] = [];
    const uploads: Request[] = [];
    await using _ = msw.intercept(
      http.post(uploadsHref, ({ request }) => {
        uploads.push(request);
        return HttpResponse.json(chartReceipt);
      }),
      http.post(`${zukhrufApi}/:sessionId`, async ({ request, params }) => {
        posts.push(request);
        if (posts.length > 1) return accepted(String(params.sessionId));
        await answerFirst.promise;
        return HttpResponse.json(invalidMessage, { status: 400 });
      }),
      http.get(`${zukhrufApi}/:sessionId/stream`, () => answer('Seen.')),
    );
    using held = new DisposableStack();
    held.defer(answerFirst.resolve);
    function Toggled() {
      const [composer, setComposer] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setComposer(!composer)}>
            Toggle composer
          </button>
          <Chat composer={composer} draftKey={draftKey} />
        </>
      );
    }
    renderChat(<Toggled />);
    const user = userEvent.setup();
    await attachChart(user);
    await user.click(prompt());
    await user.keyboard('look{Enter}');
    await vi.waitFor(() => expect(bubbles()).toEqual(['[Image #1] look']));
    await user.click(screen.getByRole('button', { name: 'Toggle composer' }));

    answerFirst.resolve();
    await vi.waitFor(() => expect(bubbles()).toEqual([]));
    await user.click(screen.getByRole('button', { name: 'Toggle composer' }));

    await vi.waitFor(() => expect(prompt().textContent).toBe('look'));
    expect(tileSources()).toEqual([
      { name: '[Image #1]', src: chartReceipt.url },
    ]);
    await user.click(prompt());
    await user.keyboard('{Enter}');
    await vi.waitFor(() => expect(posts).toHaveLength(2));
    expect({
      resend: await postedUploads(posts[1]),
      uploadRequests: uploads.length,
    }).toEqual({ resend: [chartReceipt], uploadRequests: 1 });
  });
});

function Queued() {
  const { messages } = useMessageQueue();
  return <output aria-label="queued">{messages.length}</output>;
}
const queued = () => screen.getByLabelText('queued').textContent;

describe('a refused turn after clearStoredDrafts() (#6577)', () => {
  it('gives nothing back of a prefill sent before the clear, when the server refuses it after', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    stack.defer(clearPrefill);
    const draftKey = `draft-${crypto.randomUUID()}`;
    stack.defer(() => localStorage.removeItem(`composer-draft:v1:${draftKey}`));
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    await using _ = msw.intercept(
      http.post(`${zukhrufApi}/:sessionId`, async () => {
        await release.promise;
        return HttpResponse.json(invalidMessage, { status: 400 });
      }),
    );
    using held = new DisposableStack();
    held.defer(release.resolve);
    writePrefill({
      prompt: 'previous user secret',
      persistedPrompt: 'previous user secret',
      targetChatId: chatId,
    });
    renderChat(<Chat draftKey={draftKey} />);
    await vi.waitFor(() => expect(bubbles()).toEqual(['previous user secret']));

    clearStoredDrafts();
    release.resolve();
    await vi.waitFor(() => expect(bubbles()).toEqual([]));
    await act(async () => {});

    expect({
      composer: prompt().textContent,
      alerts: screen.queryAllByRole('alert').map((alert) => alert.textContent),
      stored: localStorage.getItem(`composer-draft:v1:${draftKey}`),
    }).toEqual({ composer: '', alerts: [], stored: null });
  });

  it('sends no prefill written before the clear', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    stack.defer(clearPrefill);
    const posted: string[] = [];
    const nextPosted: PromiseWithResolvers<void> = Promise.withResolvers();
    await using _ = msw.intercept(
      http.post(`${zukhrufApi}/:sessionId`, async ({ request, params }) => {
        const text = await postedText(request);
        posted.push(text);
        if (text === 'next') nextPosted.resolve();
        return accepted(String(params.sessionId));
      }),
      http.get(`${zukhrufApi}/:sessionId/stream`, () => answer('Answer.')),
    );
    writePrefill({
      prompt: 'previous user secret',
      persistedPrompt: 'previous user secret',
      targetChatId: chatId,
    });

    clearStoredDrafts();
    renderChat(<Chat />);
    await ask('next');
    await nextPosted.promise;

    expect({
      posted,
      first: bubbles()[0],
      prefill: readPrefill(),
    }).toEqual({ posted: ['next'], first: 'next', prefill: null });
  });

  it('sends no queued follow-up typed before the clear', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const draftKey = `draft-${crypto.randomUUID()}`;
    stack.defer(() => localStorage.removeItem(`composer-draft:v1:${draftKey}`));
    const firstEnds: PromiseWithResolvers<void> = Promise.withResolvers();
    const nextPosted: PromiseWithResolvers<void> = Promise.withResolvers();
    const posted: string[] = [];
    let streams = 0;
    await using _ = msw.intercept(
      http.post(`${zukhrufApi}/:sessionId`, async ({ request, params }) => {
        const text = await postedText(request);
        posted.push(text);
        if (text === 'next') nextPosted.resolve();
        return accepted(String(params.sessionId));
      }),
      http.get(`${zukhrufApi}/:sessionId/stream`, async () => {
        streams += 1;
        if (streams === 1) await firstEnds.promise;
        return answer('First answer.');
      }),
    );
    using held = new DisposableStack();
    held.defer(firstEnds.resolve);
    renderChat(
      <>
        <Chat draftKey={draftKey} />
        <Queued />
      </>,
    );
    const user = await ask('first');
    await vi.waitFor(() => expect(streams).toBe(1));
    await user.keyboard('previous user secret{Enter}');
    await vi.waitFor(() => expect(queued()).toBe('1'));

    clearStoredDrafts();
    await vi.waitFor(() => expect(queued()).toBe('0'));
    await user.keyboard('next{Enter}');
    await vi.waitFor(() => expect(queued()).toBe('1'));
    firstEnds.resolve();
    await nextPosted.promise;
    await act(async () => {});

    expect({
      posted,
      composer: prompt().textContent,
      alerts: screen.queryAllByRole('alert').map((alert) => alert.textContent),
      stored: localStorage.getItem(`composer-draft:v1:${draftKey}`),
    }).toEqual({
      posted: ['first', 'next'],
      composer: '',
      alerts: [],
      stored: null,
    });
  });

  it('aborts the upload of a follow-up sent before the clear, and sends nothing of it', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const draftKey = `draft-${crypto.randomUUID()}`;
    stack.defer(() => localStorage.removeItem(`composer-draft:v1:${draftKey}`));
    const firstEnds: PromiseWithResolvers<void> = Promise.withResolvers();
    const uploadEnds: PromiseWithResolvers<void> = Promise.withResolvers();
    const nextPosted: PromiseWithResolvers<void> = Promise.withResolvers();
    const posted: string[] = [];
    const uploadSignals: AbortSignal[] = [];
    let streams = 0;
    await using _ = msw.intercept(
      http.post(uploadsHref, async ({ request }) => {
        uploadSignals.push(request.signal);
        await uploadEnds.promise;
        return HttpResponse.json(chartReceipt);
      }),
      http.post(`${zukhrufApi}/:sessionId`, async ({ request, params }) => {
        const text = await postedText(request);
        posted.push(text);
        if (text === 'next') nextPosted.resolve();
        return accepted(String(params.sessionId));
      }),
      http.get(`${zukhrufApi}/:sessionId/stream`, async () => {
        streams += 1;
        if (streams === 1) await firstEnds.promise;
        return answer('First answer.');
      }),
    );
    using held = new DisposableStack();
    held.defer(firstEnds.resolve);
    held.defer(uploadEnds.resolve);
    renderChat(<Chat draftKey={draftKey} />);
    const user = await ask('first');
    await vi.waitFor(() => expect(streams).toBe(1));
    await attachChart(user);
    await user.click(prompt());
    await user.keyboard(' previous user secret{Enter}');
    await vi.waitFor(() => expect(uploadSignals).toHaveLength(1));

    clearStoredDrafts();
    await vi.waitFor(() => expect(uploadSignals[0]?.aborted).toBe(true));
    uploadEnds.resolve();
    await user.click(prompt());
    await user.keyboard('next{Enter}');
    await vi.waitFor(() => expect(prompt().textContent).toBe(''));
    firstEnds.resolve();
    await nextPosted.promise;
    await act(async () => {});

    expect({
      posted,
      composer: prompt().textContent,
      alerts: screen.queryAllByRole('alert').map((alert) => alert.textContent),
      stored: localStorage.getItem(`composer-draft:v1:${draftKey}`),
    }).toEqual({
      posted: ['first', 'next'],
      composer: '',
      alerts: [],
      stored: null,
    });
  });

  it('gives nothing back of a refused prefill no composer took before the clear', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    stack.defer(clearPrefill);
    await using _ = msw.intercept(
      http.post(`${zukhrufApi}/:sessionId`, () =>
        HttpResponse.json(invalidMessage, { status: 400 }),
      ),
    );
    writePrefill({
      prompt: 'previous user secret',
      persistedPrompt: 'previous user secret',
      targetChatId: chatId,
    });
    function Toggled() {
      const [composer, setComposer] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setComposer(!composer)}>
            Toggle composer
          </button>
          <Chat composer={composer} />
        </>
      );
    }
    renderChat(<Toggled />);
    await vi.waitFor(() =>
      expect(screen.queryByRole('alert')?.textContent).toBe(chatRefused),
    );

    clearStoredDrafts();
    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: 'Toggle composer' }));
    await act(async () => {});

    expect({
      composer: prompt().textContent,
      alert: composerAlert(),
    }).toEqual({ composer: '', alert: null });
  });

  it('gives back a queued follow-up sent after the clear, when the server refuses it', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const firstEnds: PromiseWithResolvers<void> = Promise.withResolvers();
    let streams = 0;
    await using _ = msw.intercept(
      http.post(`${zukhrufApi}/:sessionId`, async ({ request, params }) =>
        (await postedText(request)) === 'next user question'
          ? HttpResponse.json(invalidMessage, { status: 400 })
          : accepted(String(params.sessionId)),
      ),
      http.get(`${zukhrufApi}/:sessionId/stream`, async () => {
        streams += 1;
        if (streams === 1) await firstEnds.promise;
        return answer('First answer.');
      }),
    );
    using held = new DisposableStack();
    held.defer(firstEnds.resolve);
    renderChat(<Chat />);
    const user = await ask('first');
    await vi.waitFor(() => expect(streams).toBe(1));

    clearStoredDrafts();
    await user.keyboard('next user question{Enter}');
    await vi.waitFor(() => expect(prompt().textContent).toBe(''));
    firstEnds.resolve();

    await vi.waitFor(() =>
      expect({
        composer: prompt().textContent,
        alert: composerAlert(),
      }).toEqual({ composer: 'next user question', alert: sendRefused }),
    );
  });
});

describe('MessagesError (#6509)', () => {
  const rateLimited = new APICallError({
    message: 'Too many requests',
    url: `${zukhrufApi}/${chatId}/stream`,
    requestBodyValues: {},
    statusCode: 429,
    responseBody: '{}',
  });

  it("falls back to the catalog's sentence when children return undefined, and shows the text they return", () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const fallback = render(
      <MessagesError error={rateLimited} onRetry={() => {}}>
        {() => undefined}
      </MessagesError>,
    );
    const fellBack = screen.getByRole('alert').textContent;
    fallback.unmount();
    render(
      <MessagesError error={rateLimited} onRetry={() => {}}>
        {() => 'The host says wait.'}
      </MessagesError>,
    );

    expect({
      fellBack,
      replaced: screen.getByRole('alert').textContent,
    }).toEqual({
      fellBack: 'Too many requests. Wait a moment, then try again.',
      replaced: 'The host says wait.',
    });
  });

  it('shows a failed stream without onRetry, with no button', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    render(<MessagesError error={new Error('stream broke')} />);

    expect({
      alert: screen.getByRole('alert').textContent,
      buttons: screen.queryAllByRole('button'),
    }).toEqual({ alert: chatError, buttons: [] });
  });
});
