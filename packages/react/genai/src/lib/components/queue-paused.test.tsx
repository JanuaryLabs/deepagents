import { createClock } from '@sinonjs/fake-timers';
import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { Toaster } from '@zukhruf/shadcn';
import { Msw, type MswInterception } from '@zukhruf/testing/msw';
import { ClockProvider } from '@zukhruf/ui';
import type { ChatStatus, UIMessage } from 'ai';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';

import {
  AgentProvider,
  ChatComposer,
  MessageQueue,
  ZukhrufChatTransport,
  persistedPromptOf,
  useAgent,
  useAgentStatus,
  useMessageQueue,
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
const pausedHeader = 'Queue paused because you interrupted';

function frames(chunks: readonly object[]) {
  return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('');
}

type FirstTurnEnd =
  | { type: 'finish'; finishReason: 'interrupted' }
  | { type: 'error'; errorText: string };

/**
 * The first `openTurns` turns stream 'Thinking' and stay open until their
 * request aborts; the first one also ends when `firstEnds` resolves: a
 * `finish` chunk ends it, an `error` chunk fails it and the AI SDK stops
 * reading. Every later turn answers 'Answer N.' at once.
 */
function turnStreams(
  firstEnds: Promise<FirstTurnEnd> = new Promise(() => {}),
  openTurns = 1,
) {
  let turns = 0;
  return http.get(`${zukhrufApi}/:sessionId/stream`, ({ request }) => {
    turns += 1;
    const turn = turns;
    if (turn > openTurns) {
      return new HttpResponse(
        frames([
          { type: 'start' },
          { type: 'text-start', id: `t${turn}` },
          { type: 'text-delta', id: `t${turn}`, delta: `Answer ${turn}.` },
          { type: 'text-end', id: `t${turn}` },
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
          if (turn > 1) return;
          void firstEnds.then((end) => {
            if (end.type === 'error') {
              controller.enqueue(encoder.encode(frames([end])));
              return;
            }
            controller.enqueue(
              encoder.encode(
                frames([{ type: 'text-end', id: 't1' }, end]) +
                  'data: [DONE]\n\n',
              ),
            );
            controller.close();
          });
        },
      }),
      { headers: sse },
    );
  });
}

/** Accepts every turn and records the text of each message posted, in order. */
function acceptTurns(posted: string[]) {
  let turn = 0;
  return http.post<{ sessionId: string }, { message: UIMessage }>(
    `${zukhrufApi}/:sessionId`,
    async ({ params, request }) => {
      turn += 1;
      const body = await request.clone().json();
      posted.push(
        body.message.parts
          .map((part) => (part.type === 'text' ? part.text : ''))
          .join(''),
      );
      return HttpResponse.json(
        { ok: true, sessionId: params.sessionId, turnId: `turn-${turn}` },
        { status: 202 },
      );
    },
  );
}

/** Every turn ends at once, waiting for the user to approve a tool call. */
function approvalRequestStreams() {
  return http.get(
    `${zukhrufApi}/:sessionId/stream`,
    () =>
      new HttpResponse(
        frames([
          { type: 'start' },
          {
            type: 'tool-input-available',
            toolCallId: 'call-1',
            toolName: 'deleteFile',
            input: { path: 'notes.md' },
            dynamic: true,
          },
          {
            type: 'tool-approval-request',
            approvalId: 'approval-1',
            toolCallId: 'call-1',
          },
          { type: 'finish' },
        ]) + 'data: [DONE]\n\n',
        { headers: sse },
      ),
  );
}

const acceptCancel = () =>
  http.post(
    `${zukhrufApi}/:sessionId/cancel`,
    () => new HttpResponse(null, { status: 204 }),
  );

/** A host's queue strip: the paused header, then each queued message. */
function QueueStrip() {
  const queue = useMessageQueue();
  if (queue.messages.length === 0) return null;
  return (
    <MessageQueue.Root>
      <MessageQueue.Paused />
      <ol aria-label="queue">
        {queue.messages.map((message) => (
          <li key={message.id}>
            <MessageQueue.Text>{persistedPromptOf(message)}</MessageQueue.Text>
          </li>
        ))}
      </ol>
    </MessageQueue.Root>
  );
}

const running: readonly ChatStatus[] = ['submitted', 'streaming'];

function Chat({ stopWhen = running }: { stopWhen?: readonly ChatStatus[] }) {
  const { submit } = useAgent();
  const { status } = useAgentStatus();
  return (
    <>
      <output aria-label="status">{status}</output>
      <ChatComposer.Provider
        onSubmit={({ prompt, persistedPrompt }) =>
          submit({ prompt, persistedPrompt })
        }
      >
        <ChatComposer.Root>
          <QueueStrip />
          <ChatComposer.Content>
            <ChatComposer.Editor />
            <ChatComposer.Error />
          </ChatComposer.Content>
          <ChatComposer.Toolbar>
            {stopWhen.includes(status) ? <ChatComposer.Stop /> : null}
          </ChatComposer.Toolbar>
        </ChatComposer.Root>
      </ChatComposer.Provider>
    </>
  );
}

function renderChat(chat = <Chat />) {
  const user = userEvent.setup();
  render(
    <ClockProvider clock={createClock()}>
      <Toaster>
        <AgentProvider
          chatId="11111111-1111-4111-8111-111111111111"
          transport={new ZukhrufChatTransport({ capabilities })}
          onResetChat={() => {}}
        >
          {chat}
        </AgentProvider>
      </Toaster>
    </ClockProvider>,
  );
  const editor = screen.getByRole('textbox', { name: 'Rich prompt composer' });
  return {
    user,
    editor,
    async send(text: string) {
      await user.click(editor);
      await user.keyboard(`${text}{Enter}`);
    },
  };
}

const status = () => screen.getByLabelText('status').textContent;
const queued = () =>
  Array.from(
    screen.queryByRole('list', { name: 'queue' })?.querySelectorAll('li') ?? [],
    (item) => item.textContent,
  );

/** Sends 'first', queues 'second' while it streams, and presses Stop. */
async function stopWithQueuedMessage(interception: MswInterception) {
  const chat = renderChat();
  await chat.send('first');
  await vi.waitFor(() => expect(status()).toBe('streaming'));
  await chat.send('second');
  await vi.waitFor(() => expect(queued()).toEqual(['second']));
  await chat.user.click(screen.getByRole('button', { name: 'Stop streaming' }));
  await vi.waitFor(() => expect(status()).toBe('ready'));
  await laterRequestAnswered(interception);
  return chat;
}

describe('A queue held after an interrupt (#6395)', () => {
  it('shows no paused header while a message waits behind a running answer', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const posted: string[] = [];
    await using interception = msw.intercept(
      acceptTurns(posted),
      turnStreams(),
      acceptCancel(),
    );

    const chat = renderChat();
    await chat.send('first');
    await vi.waitFor(() => expect(status()).toBe('streaming'));
    await chat.send('second');
    await vi.waitFor(() => expect(queued()).toEqual(['second']));

    expect({
      header: screen.queryByText(pausedHeader),
      resume: screen.queryByRole('button', { name: 'Resume' }),
      posted,
    }).toEqual({ header: null, resume: null, posted: ['first'] });
  });

  it('shows the paused header with Resume after Stop, and sends nothing', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const posted: string[] = [];
    await using interception = msw.intercept(
      acceptTurns(posted),
      turnStreams(),
      acceptCancel(),
    );

    await stopWithQueuedMessage(interception);

    expect({
      header: screen.queryByText(pausedHeader) !== null,
      resume: screen.queryByRole('button', { name: 'Resume' }) !== null,
      queued: queued(),
      posted,
    }).toEqual({
      header: true,
      resume: true,
      queued: ['second'],
      posted: ['first'],
    });
  });

  it('sends the first queued message on Resume, and the header goes away while the rest wait', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const posted: string[] = [];
    await using interception = msw.intercept(
      acceptTurns(posted),
      turnStreams(undefined, 2),
      acceptCancel(),
    );

    const chat = renderChat();
    await chat.send('first');
    await vi.waitFor(() => expect(status()).toBe('streaming'));
    await chat.send('second');
    await chat.send('third');
    await vi.waitFor(() => expect(queued()).toEqual(['second', 'third']));
    await chat.user.click(
      screen.getByRole('button', { name: 'Stop streaming' }),
    );
    await vi.waitFor(() => expect(status()).toBe('ready'));
    await laterRequestAnswered(interception);
    await chat.user.click(screen.getByRole('button', { name: 'Resume' }));
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    await vi.waitFor(() => expect(status()).toBe('streaming'));
    await laterRequestAnswered(interception);

    expect({
      header: screen.queryByText(pausedHeader),
      queued: queued(),
      posted,
    }).toEqual({
      header: null,
      queued: ['third'],
      posted: ['first', 'second'],
    });
  });

  it('shows the paused header when the answer ends interrupted without Stop', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const posted: string[] = [];
    const firstEnds = Promise.withResolvers<FirstTurnEnd>();
    await using interception = msw.intercept(
      acceptTurns(posted),
      turnStreams(firstEnds.promise),
      acceptCancel(),
    );

    const chat = renderChat();
    await chat.send('first');
    await vi.waitFor(() => expect(status()).toBe('streaming'));
    await chat.send('second');
    await vi.waitFor(() => expect(queued()).toEqual(['second']));
    firstEnds.resolve({ type: 'finish', finishReason: 'interrupted' });
    await vi.waitFor(() => expect(status()).toBe('ready'));
    await laterRequestAnswered(interception);

    expect({
      header: screen.queryByText(pausedHeader) !== null,
      queued: queued(),
      posted,
    }).toEqual({ header: true, queued: ['second'], posted: ['first'] });
  });

  it('shows the paused header after Stop while the turn waits for a tool approval, and sends nothing', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const posted: string[] = [];
    await using interception = msw.intercept(
      acceptTurns(posted),
      approvalRequestStreams(),
      acceptCancel(),
    );

    const chat = renderChat(
      <Chat stopWhen={['submitted', 'streaming', 'ready']} />,
    );
    await chat.send('first');
    await vi.waitFor(() => expect(posted).toEqual(['first']));
    await vi.waitFor(() => expect(status()).toBe('ready'));
    await chat.send('second');
    await vi.waitFor(() => expect(queued()).toEqual(['second']));
    await chat.user.click(
      screen.getByRole('button', { name: 'Stop streaming' }),
    );
    await laterRequestAnswered(interception);

    expect({
      header: screen.queryByText(pausedHeader) !== null,
      queued: queued(),
      posted,
    }).toEqual({ header: true, queued: ['second'], posted: ['first'] });
  });

  it('keeps showing only the queued rows when the answer fails, as the AI SDK also holds its queue then', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const posted: string[] = [];
    const firstEnds = Promise.withResolvers<FirstTurnEnd>();
    await using interception = msw.intercept(
      acceptTurns(posted),
      turnStreams(firstEnds.promise),
      acceptCancel(),
    );

    const chat = renderChat();
    await chat.send('first');
    await vi.waitFor(() => expect(status()).toBe('streaming'));
    await chat.send('second');
    await vi.waitFor(() => expect(queued()).toEqual(['second']));
    firstEnds.resolve({ type: 'error', errorText: 'The model failed.' });
    await vi.waitFor(() => expect(status()).toBe('error'));
    await laterRequestAnswered(interception);

    expect({
      header: screen.queryByText(pausedHeader),
      queued: queued(),
      posted,
    }).toEqual({ header: null, queued: ['second'], posted: ['first'] });
  });
});

describe('A send while the queue is held (#6395)', () => {
  it('asks before sending, and Send message sends the queued message first, then the new one', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const posted: string[] = [];
    await using interception = msw.intercept(
      acceptTurns(posted),
      turnStreams(),
      acceptCancel(),
    );

    const chat = await stopWithQueuedMessage(interception);
    await chat.send('third');
    const dialog = await screen.findByRole('alertdialog');
    const asked = {
      title: within(dialog).getByRole('heading').textContent,
      body: within(dialog).getByText(/You are about to send/).textContent,
      buttons: within(dialog)
        .getAllByRole('button')
        .map((button) => button.textContent),
      posted: [...posted],
    };
    await chat.user.click(
      within(dialog).getByRole('button', { name: 'Send message' }),
    );
    await vi.waitFor(() => expect(posted).toHaveLength(3));

    expect({ asked, posted }).toEqual({
      asked: {
        title: 'Send message?',
        body: 'You are about to send a message. Do you want to clear the 1 previously queued?',
        buttons: ['Clear queue', 'Send message'],
        posted: ['first'],
      },
      posted: ['first', 'second', 'third'],
    });
  });

  it('sends only the new message on Clear queue', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const posted: string[] = [];
    await using interception = msw.intercept(
      acceptTurns(posted),
      turnStreams(),
      acceptCancel(),
    );

    const chat = await stopWithQueuedMessage(interception);
    await chat.send('third');
    const dialog = await screen.findByRole('alertdialog');
    await chat.user.click(
      within(dialog).getByRole('button', { name: 'Clear queue' }),
    );
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    await vi.waitFor(() => expect(status()).toBe('ready'));
    await laterRequestAnswered(interception);

    expect({
      posted,
      queued: queued(),
      header: screen.queryByText(pausedHeader),
    }).toEqual({ posted: ['first', 'third'], queued: [], header: null });
  });

  it('sends nothing when the dialog is closed, and gives the draft back with no alert', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const posted: string[] = [];
    await using interception = msw.intercept(
      acceptTurns(posted),
      turnStreams(),
      acceptCancel(),
    );

    const chat = await stopWithQueuedMessage(interception);
    await chat.send('third');
    await screen.findByRole('alertdialog');
    await chat.user.keyboard('{Escape}');
    await vi.waitFor(() =>
      expect(screen.queryByRole('alertdialog')).toBeNull(),
    );
    await laterRequestAnswered(interception);

    expect({
      draft: chat.editor.textContent,
      alert: screen.queryByRole('alert'),
      posted,
      queued: queued(),
      header: screen.queryByText(pausedHeader) !== null,
    }).toEqual({
      draft: 'third',
      alert: null,
      posted: ['first'],
      queued: ['second'],
      header: true,
    });
  });

  it('asks before sending while the Stop that held the queue still waits for the cancel (#6587)', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const posted: string[] = [];
    const answer: PromiseWithResolvers<void> = Promise.withResolvers();
    await using interception = msw.intercept(
      acceptTurns(posted),
      turnStreams(),
      http.post(`${zukhrufApi}/:sessionId/cancel`, async () => {
        await answer.promise;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    using held = new DisposableStack();
    held.defer(answer.resolve);

    const chat = await stopWithQueuedMessage(interception);
    await chat.send('third');
    const dialog = await screen.findByRole('alertdialog', {}, { timeout: 500 });

    expect({
      title: within(dialog).getByRole('heading').textContent,
      posted,
    }).toEqual({ title: 'Send message?', posted: ['first'] });
  });
});
