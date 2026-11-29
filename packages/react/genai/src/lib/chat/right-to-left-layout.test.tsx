import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { UIMessage } from 'ai';
import { expect, test } from 'vitest';

import { StoredMessagesTransport } from '../../testing/stored-messages-transport.ts';
import type { ComponentRegistry } from '../tools/registry.ts';
import { AgentProvider } from './agent-context.tsx';
import { AgentHeader } from './chat.tsx';
import {
  IndexProgress,
  type IndexProgressEvent,
} from './trajectory/IndexProgressSegment.tsx';
import { CompactMessages } from './trajectory/trajectories/compact-messages.tsx';

const physicalDirectionClass =
  /(?:^|:)!?-?(?:m[lr]|p[lr]|left|right|border-[lr]|rounded-[lr]|rounded-[tb][lr]|text-(?:left|right))(?:-|$)/;

function physicalDirectionClasses(container: HTMLElement) {
  return [...container.querySelectorAll('[class]')].flatMap((element) =>
    (element.getAttribute('class') ?? '')
      .split(/\s+/)
      .filter((token) => physicalDirectionClass.test(token)),
  );
}

const registry: ComponentRegistry = {
  runQuery: {
    static: true,
    component: () => null,
    label: () => ({ name: 'runQuery', args: { db: 'ds1' } }),
  },
};

const indexEvents: IndexProgressEvent[] = [
  { type: 'index:start', message: 'Indexing' },
  { type: 'phase:start', phase: 'tables', message: 'Reading tables' },
];

const adapterEvents: IndexProgressEvent[] = [
  { type: 'index:start', message: 'Indexing' },
  { type: 'adapter:start', adapter: 'postgres', message: 'Reading postgres' },
  {
    type: 'phase:start',
    adapter: 'postgres',
    phase: 'tables',
    message: 'Reading tables',
  },
];

test('in a right-to-left page no rendered part carries a left or right class (#6224)', async () => {
  const user = userEvent.setup();
  const question: UIMessage = {
    id: 'user-1',
    role: 'user',
    parts: [{ type: 'text', text: 'ما جرعة أبيكسابان؟' }],
    metadata: { reminders: [{ id: 'r-1', text: 'أجب بالعربية' }] },
  };
  const answer: UIMessage = {
    id: 'asst-1',
    role: 'assistant',
    parts: [
      {
        type: 'tool-runQuery',
        toolCallId: 'tc-1',
        state: 'output-available',
        input: { db: 'ds1' },
        output: 'ok',
      },
      {
        type: 'tool-runQuery',
        toolCallId: 'tc-2',
        state: 'output-available',
        input: { db: 'ds1' },
        output: 'ok',
      },
    ],
  };
  const followUp: UIMessage = {
    id: 'user-2',
    role: 'user',
    parts: [{ type: 'text', text: 'وللأطفال؟' }],
  };
  const messages = [question, answer, followUp];
  try {
    const { container } = render(
      <div dir="rtl">
        <AgentProvider
          chatId="right-to-left-layout-test"
          debugMode={false}
          registry={registry}
          transport={new StoredMessagesTransport()}
          onResetChat={() => undefined}
          skipInitialView
        >
          <AgentHeader.Root>
            <AgentHeader.Title>المريض</AgentHeader.Title>
          </AgentHeader.Root>
          <CompactMessages.Root messages={messages} status="submitted">
            <CompactMessages.List>
              {messages.map((message, index) => (
                <CompactMessages.Item
                  key={message.id}
                  message={message}
                  index={index}
                >
                  {message.role === 'user' ? (
                    <CompactMessages.UserBubble />
                  ) : (
                    <CompactMessages.AssistantContent />
                  )}
                </CompactMessages.Item>
              ))}
            </CompactMessages.List>
            <CompactMessages.Thinking />
          </CompactMessages.Root>
          <IndexProgress.Root events={indexEvents}>
            <IndexProgress.Trigger />
            <IndexProgress.Content>
              <IndexProgress.EventLog />
            </IndexProgress.Content>
          </IndexProgress.Root>
          <IndexProgress.PerAdapter events={adapterEvents} />
        </AgentProvider>
      </div>,
    );

    await user.click(screen.getByRole('button', { name: /1 reminder/ }));

    expect(screen.getByText('أجب بالعربية')).toBeInTheDocument();
    expect(
      screen
        .getAllByText(/runQuery\(/)
        .map((line) => line.closest('[dir]')?.getAttribute('dir')),
    ).toEqual(['ltr', 'ltr']);
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.getAllByText('Reading tables')).toHaveLength(2);
    expect(physicalDirectionClasses(container)).toEqual([]);
  } finally {
    cleanup();
  }
});
