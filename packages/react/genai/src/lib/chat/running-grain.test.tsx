import { createClock } from '@sinonjs/fake-timers';
import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { Msw } from '@zukhruf/testing/msw';
import { ClockProvider } from '@zukhruf/ui';
import type { ChatStatus, ChatTransport, UIMessage } from 'ai';
import { HttpResponse, http } from 'msw';
import { type ComponentProps, useEffect } from 'react';
import { describe, expect, it, vi } from 'vitest';

import {
  AgentProvider,
  CompactMessages,
  ZukhrufChatTransport,
  useAgent,
  useAgentMessages,
  useAgentStatus,
  useMessageItem,
  useMessagesStatus,
} from '@deepagents/react-genai';

const idleTransport: ChatTransport<UIMessage> & {
  uploadFile: () => never;
  cancel: () => never;
} = {
  sendMessages: () => Promise.reject(new Error('No sends expected')),
  reconnectToStream: () => Promise.resolve(null),
  uploadFile: () => {
    throw new Error('No uploads expected');
  },
  cancel: () => {
    throw new Error('No cancels expected');
  },
};

const finishedText = 'The first answer has seven words in it.';
const finishedAnswer: UIMessage = {
  id: 'a1-done',
  role: 'assistant',
  parts: [{ type: 'text', text: finishedText, state: 'done' }],
};
const question: UIMessage = {
  id: 'u2',
  role: 'user',
  parts: [{ type: 'text', text: 'And then?' }],
};
const streamingAnswer: UIMessage = {
  id: 'a2',
  role: 'assistant',
  parts: [
    { type: 'text', text: 'The second answer is still', state: 'streaming' },
  ],
};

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
const frames = (chunks: readonly object[]) =>
  chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('');

/** Accepts every turn; each turn's stream sends `chunks` and stays open until its request aborts. */
function heldTurns(chunks: readonly object[]) {
  let turns = 0;
  const encoder = new TextEncoder();
  return [
    http.post<{ sessionId: string }>(
      `${zukhrufApi}/:sessionId`,
      ({ params }) => {
        turns += 1;
        return HttpResponse.json(
          { ok: true, sessionId: params.sessionId, turnId: `turn-${turns}` },
          { status: 202 },
        );
      },
    ),
    http.get(`${zukhrufApi}/:sessionId/stream`, ({ request }) => {
      return new HttpResponse(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(frames(chunks)));
            request.signal.addEventListener('abort', () => controller.close(), {
              once: true,
            });
          },
        }),
        { headers: sse },
      );
    }),
  ];
}

function AskButton() {
  const { submit } = useAgent();
  return (
    <button
      type="button"
      onClick={() =>
        void submit({ prompt: 'And then?', persistedPrompt: 'And then?' })
      }
    >
      Ask
    </button>
  );
}

function Messages() {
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

function renderChat(
  initialMessages: UIMessage[],
  transport: ComponentProps<typeof AgentProvider>['transport'],
  debugMode: boolean,
) {
  render(
    <AgentProvider
      chatId="11111111-1111-4111-8111-111111111111"
      transport={transport}
      initialMessages={initialMessages}
      debugMode={debugMode}
      onResetChat={() => {}}
    >
      <AskButton />
      <Messages />
    </AgentProvider>,
  );
}

const hi: UIMessage = {
  id: 'u0',
  role: 'user',
  parts: [{ type: 'text', text: 'Hi' }],
};

/**
 * The chat holds `history`, the user asks again, and the new answer streams
 * until it shows `shows`. Returns the new answer's region name.
 */
async function askAgain(
  history: UIMessage[],
  shows: RegExp,
  debugMode: boolean,
) {
  renderChat(history, new ZukhrufChatTransport({ capabilities }), debugMode);
  await userEvent.setup().click(screen.getByRole('button', { name: 'Ask' }));
  const newest = `assistant ${history.length + 1}`;
  await vi.waitFor(() =>
    expect(screen.getByRole('region', { name: newest })).toHaveTextContent(
      shows,
    ),
  );
  return newest;
}

const animatedWords = (name: string) =>
  screen.getByRole('region', { name }).querySelectorAll('[data-sd-animate]')
    .length;

describe('only the part the run is writing animates (#6451)', () => {
  it('an earlier answer has no animated words while a newer answer streams', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    await using _ = new Msw().intercept(
      ...heldTurns([
        { type: 'start' },
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: 'The second answer is' },
      ]),
    );
    const newest = await askAgain(
      [hi, finishedAnswer],
      /The second answer is/,
      false,
    );

    expect(animatedWords('assistant 1')).toBe(0);
    expect(animatedWords(newest)).toBeGreaterThan(0);
  });

  it('a finished text part of the streaming answer stops animating', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    await using _ = new Msw().intercept(
      ...heldTurns([
        { type: 'start' },
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: 'The label gives a dose.' },
        // A cited text is answer text, not narration of the tool call after it.
        {
          type: 'text-end',
          id: 't1',
          citations: [
            {
              source: {
                type: 'source',
                sourceType: 'url',
                id: 'https://example.org/label',
                url: 'https://example.org/label',
              },
            },
          ],
        },
        {
          type: 'tool-input-available',
          toolCallId: 'call-1',
          toolName: 'search',
          input: {},
        },
        { type: 'tool-output-available', toolCallId: 'call-1', output: {} },
        { type: 'text-start', id: 't2' },
        { type: 'text-delta', id: 't2', delta: 'Here is what I found' },
      ]),
    );
    const newest = await askAgain(
      [hi, finishedAnswer],
      /Here is what I found/,
      false,
    );

    const region = screen.getByRole('region', { name: newest });
    const animatedIn = (text: RegExp) =>
      Array.from(region.querySelectorAll('.text-sm'))
        .find((block) => text.test(block.textContent))
        ?.querySelectorAll('[data-sd-animate]').length;
    expect(animatedIn(/The label gives a dose/)).toBe(0);
    expect(animatedIn(/Here is what I found/)).toBeGreaterThan(0);
  });

  it('a cut answer does not animate once the run ends', () => {
    try {
      renderChat([question, streamingAnswer], idleTransport, false);

      expect(
        within(screen.getByRole('region', { name: 'assistant 1' })).getByText(
          /The second answer is still/,
        ),
      ).toBeInTheDocument();
      expect(animatedWords('assistant 1')).toBe(0);
    } finally {
      cleanup();
    }
  });

  it('earlier reasoning does not animate while a newer answer streams', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    await using _ = new Msw().intercept(
      ...heldTurns([
        { type: 'start' },
        { type: 'reasoning-start', id: 'r1' },
        {
          type: 'reasoning-delta',
          id: 'r1',
          delta: 'Still weighing the options',
        },
      ]),
    );
    const newest = await askAgain(
      [
        hi,
        {
          id: 'a1',
          role: 'assistant',
          parts: [
            {
              type: 'reasoning',
              text: 'Weighing the two options here.',
              state: 'done',
            },
          ],
        },
      ],
      /Still weighing the options/,
      true,
    );

    expect(
      screen.getByRole('region', { name: 'assistant 1' }),
    ).toHaveTextContent(/Weighing the two options here/);
    expect(animatedWords('assistant 1')).toBe(0);
    expect(animatedWords(newest)).toBeGreaterThan(0);
  });
  it('a finished reasoning part of the streaming answer stops animating', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    await using _ = new Msw().intercept(
      ...heldTurns([
        { type: 'start' },
        { type: 'reasoning-start', id: 'r1' },
        {
          type: 'reasoning-delta',
          id: 'r1',
          delta: 'First I list the options.',
        },
        { type: 'reasoning-end', id: 'r1' },
        { type: 'reasoning-start', id: 'r2' },
        { type: 'reasoning-delta', id: 'r2', delta: 'Now I compare them' },
      ]),
    );
    const newest = await askAgain(
      [hi, finishedAnswer],
      /Now I compare them/,
      true,
    );

    const region = screen.getByRole('region', { name: newest });
    const animatedIn = (text: RegExp) =>
      Array.from(region.querySelectorAll('.text-muted-foreground.text-xs'))
        .find((block) => text.test(block.textContent))
        ?.querySelectorAll('[data-sd-animate]').length;
    expect(animatedIn(/First I list the options/)).toBe(0);
    expect(animatedIn(/Now I compare them/)).toBeGreaterThan(0);
  });
});

describe('an earlier stopped answer stays stopped while a newer one runs (#6451)', () => {
  it("reads the earlier answer's unfinished tool as cancelled", async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    await using _ = new Msw().intercept(
      ...heldTurns([
        { type: 'start' },
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: 'The second answer is' },
      ]),
    );
    // The stopped answer is not the last one: the AI SDK queues a message
    // sent after an assistant message whose tool still waits for input.
    await askAgain(
      [
        hi,
        {
          id: 'a1',
          role: 'assistant',
          parts: [
            {
              type: 'tool-search',
              toolCallId: 'call-1',
              state: 'input-available',
              input: { query: 'weather' },
            },
          ],
        },
        question,
        finishedAnswer,
      ],
      /The second answer is/,
      false,
    );

    const region = screen.getByRole('region', { name: 'assistant 1' });
    expect(region).toHaveTextContent('Cancelled search');
    expect(region).toHaveTextContent('Cancelled by user');
    expect(region).not.toHaveTextContent('Working...');
  });
});

describe('the running status at the chat and message grain (#6453)', () => {
  it('each message item says whether the run is writing it', () => {
    function renderItems(messages: UIMessage[], status: ChatStatus) {
      const seen: Record<string, unknown> = {};
      function Probe() {
        const item = useMessageItem();
        useEffect(() => {
          seen[item.message.id] = item;
        }, [item]);
        return null;
      }
      render(
        <AgentProvider
          chatId="running-grain-items"
          transport={idleTransport}
          onResetChat={() => {}}
        >
          <CompactMessages.Root messages={messages} status={status}>
            {messages.map((message, index) => (
              <CompactMessages.Item
                key={message.id}
                message={message}
                index={index}
              >
                <Probe />
              </CompactMessages.Item>
            ))}
          </CompactMessages.Root>
        </AgentProvider>,
      );
      cleanup();
      return seen;
    }
    try {
      expect(
        renderItems([finishedAnswer, question, streamingAnswer], 'streaming'),
      ).toEqual({
        'a1-done': { message: finishedAnswer, index: 0, running: false },
        u2: { message: question, index: 1, running: false },
        a2: { message: streamingAnswer, index: 2, running: true },
      });
      expect(renderItems([finishedAnswer, question], 'submitted')).toEqual({
        'a1-done': { message: finishedAnswer, index: 0, running: false },
        u2: { message: question, index: 1, running: false },
      });
      expect(
        renderItems([finishedAnswer, question, streamingAnswer], 'ready'),
      ).toEqual({
        'a1-done': { message: finishedAnswer, index: 0, running: false },
        u2: { message: question, index: 1, running: false },
        a2: { message: streamingAnswer, index: 2, running: false },
      });
    } finally {
      cleanup();
    }
  });

  it('only the answer the run is writing hides its actions', () => {
    function copyButtons(status: ChatStatus) {
      const messages = [finishedAnswer, question, streamingAnswer];
      render(
        <ClockProvider clock={createClock()}>
          <AgentProvider
            chatId="running-grain-actions"
            transport={idleTransport}
            onResetChat={() => {}}
          >
            <CompactMessages.Root messages={messages} status={status}>
              {messages.map((message, index) => (
                <CompactMessages.Item
                  key={message.id}
                  message={message}
                  index={index}
                >
                  <section aria-label={message.id}>
                    <CompactMessages.Actions>
                      <CompactMessages.CopyAction />
                    </CompactMessages.Actions>
                  </section>
                </CompactMessages.Item>
              ))}
            </CompactMessages.Root>
          </AgentProvider>
        </ClockProvider>,
      );
      const shown = messages
        .filter((message) =>
          within(screen.getByRole('region', { name: message.id })).queryByRole(
            'button',
            { name: 'Copy message' },
          ),
        )
        .map((message) => message.id);
      cleanup();
      return shown;
    }
    try {
      expect(copyButtons('streaming')).toEqual(['a1-done', 'u2']);
      expect(copyButtons('ready')).toEqual(['a1-done', 'u2', 'a2']);
      expect(copyButtons('error')).toEqual(['a1-done', 'u2']);
    } finally {
      cleanup();
    }
  });

  it('useMessagesStatus gives the status Root was given and whether it runs', () => {
    const seen: unknown[] = [];
    function Probe() {
      seen.push(useMessagesStatus());
      return null;
    }
    try {
      for (const status of [
        'submitted',
        'streaming',
        'ready',
        'error',
      ] as const)
        render(
          <AgentProvider
            chatId={`running-grain-${status}`}
            transport={idleTransport}
            onResetChat={() => {}}
          >
            <CompactMessages.Root messages={[]} status={status}>
              <Probe />
            </CompactMessages.Root>
          </AgentProvider>,
        );

      expect(seen).toEqual([
        { status: 'submitted', running: true },
        { status: 'streaming', running: true },
        { status: 'ready', running: false },
        { status: 'error', running: false },
      ]);
    } finally {
      cleanup();
    }
  });

  it('useAgentStatus gives running while submitted and streaming, and not when ready or error', async () => {
    const firstEnds: PromiseWithResolvers<void> = Promise.withResolvers();
    let turns = 0;
    const encoder = new TextEncoder();
    const streams = http.get(`${zukhrufApi}/:sessionId/stream`, () => {
      turns += 1;
      const turn = turns;
      return new HttpResponse(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                frames([
                  { type: 'start' },
                  { type: 'text-start', id: `t${turn}` },
                  { type: 'text-delta', id: `t${turn}`, delta: 'Thinking' },
                ]),
              ),
            );
            if (turn > 1) {
              controller.enqueue(
                encoder.encode(frames([{ type: 'error', errorText: 'boom' }])),
              );
              return;
            }
            void firstEnds.promise.then(() => {
              controller.enqueue(
                encoder.encode(
                  frames([{ type: 'text-end', id: 't1' }, { type: 'finish' }]) +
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
    const firstAdmitted: PromiseWithResolvers<void> = Promise.withResolvers();
    const accept = http.post<{ sessionId: string }>(
      `${zukhrufApi}/:sessionId`,
      async ({ params }) => {
        if (turns === 0) await firstAdmitted.promise;
        return HttpResponse.json(
          {
            ok: true,
            sessionId: params.sessionId,
            turnId: `turn-${turns + 1}`,
          },
          { status: 202 },
        );
      },
    );
    let latest: unknown;
    function Chat() {
      const { submit } = useAgent();
      const status = useAgentStatus();
      useEffect(() => {
        latest = status;
      }, [status]);
      return (
        <button
          type="button"
          onClick={() => void submit({ prompt: 'hi', persistedPrompt: 'hi' })}
        >
          Ask
        </button>
      );
    }
    using stack = new DisposableStack();
    stack.defer(cleanup);
    await using _ = new Msw().intercept(accept, streams);
    using held = new DisposableStack();
    held.defer(firstAdmitted.resolve);
    const user = userEvent.setup();
    render(
      <AgentProvider
        chatId="11111111-1111-4111-8111-111111111111"
        transport={new ZukhrufChatTransport({ capabilities })}
        onResetChat={() => {}}
      >
        <Chat />
      </AgentProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Ask' }));
    await vi.waitFor(() =>
      expect(latest).toEqual({ status: 'submitted', running: true }),
    );
    firstAdmitted.resolve();
    await vi.waitFor(() =>
      expect(latest).toEqual({ status: 'streaming', running: true }),
    );
    firstEnds.resolve();
    await vi.waitFor(() =>
      expect(latest).toEqual({ status: 'ready', running: false }),
    );
    await user.click(screen.getByRole('button', { name: 'Ask' }));
    await vi.waitFor(() =>
      expect(latest).toEqual({ status: 'error', running: false }),
    );
  });
});
