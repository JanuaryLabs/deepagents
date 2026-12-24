import { createClock } from '@sinonjs/fake-timers';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from '@zukhruf/shadcn';
import { ClockProvider } from '@zukhruf/ui';
import type { ChatTransport, UIMessage } from 'ai';
import { AsyncLocalStorage } from 'node:async_hooks';
import { expect, test, vi } from 'vitest';

import {
  AgentProvider,
  CodeBlock,
  CodeBlockCopyButton,
  CompactMessages,
} from '@deepagents/react-genai';

import { clipboardWritesOnClick } from '../../testing/clipboard-writes-on-click.ts';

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

test('a JSON tool input renders highlighted tokens', async () => {
  const message: UIMessage = {
    id: 'tool-input',
    role: 'assistant',
    parts: [
      {
        type: 'tool-search',
        toolCallId: 'call-1',
        state: 'input-available',
        input: { query: 'revenue' },
      },
    ],
  };
  try {
    const { container } = render(
      <AgentProvider
        chatId="code-block-test"
        debugMode
        transport={idleTransport}
        onResetChat={() => {}}
      >
        <CompactMessages.Root messages={[message]} status="streaming">
          <CompactMessages.Item message={message} index={0}>
            <CompactMessages.AssistantContent />
          </CompactMessages.Item>
        </CompactMessages.Root>
      </AgentProvider>,
    );

    await userEvent.click(
      screen.getByRole('button', { name: /Executing search/ }),
    );

    const tokens = await vi.waitFor(() => {
      const highlighted = [
        ...container.querySelectorAll('span[style*="--shiki-light"]'),
      ].map((token) => token.textContent);
      expect(highlighted).not.toHaveLength(0);
      return highlighted;
    });
    expect(tokens.some((text) => text.includes('query'))).toBe(true);
    expect(tokens.some((text) => text.includes('revenue'))).toBe(true);
  } finally {
    cleanup();
  }
});

test('showLineNumbers numbers every line and wrap soft-wraps them', () => {
  try {
    const { container } = render(
      <CodeBlock code={'a\nb\nc'} language="text" showLineNumbers wrap />,
    );

    const content = container.querySelector('pre');
    expect(content).toHaveAttribute('data-numbered');
    expect(content).toHaveAttribute('data-wrap');
    expect(
      container.querySelectorAll('[data-slot="code-block-line"]'),
    ).toHaveLength(3);
  } finally {
    cleanup();
  }
});

test('without showLineNumbers and wrap, lines are neither numbered nor wrapped', () => {
  try {
    const { container } = render(<CodeBlock code="a" language="json" />);

    const content = container.querySelector('pre');
    expect(content).not.toHaveAttribute('data-numbered');
    expect(content).not.toHaveAttribute('data-wrap');
  } finally {
    cleanup();
  }
});

test('a language the highlighter does not know still renders its text', () => {
  try {
    render(<CodeBlock code="+++[>+<-]." language="brainfuck" />);

    expect(screen.getByText('+++[>+<-].')).toBeInTheDocument();
  } finally {
    cleanup();
  }
});

test('the copy button writes the code and shows its check for the timeout of the host clock, then the copy icon again', async () => {
  const clock = createClock();
  const copies: string[] = [];
  try {
    const { container } = render(
      <ClockProvider clock={clock}>
        <CodeBlock code="select 1" language="sql">
          <CodeBlockCopyButton
            aria-label="Copy code"
            timeout={500}
            onCopy={() => void copies.push('copied')}
          />
        </CodeBlock>
      </ClockProvider>,
    );

    const written = await clipboardWritesOnClick('Copy code');

    expect({ written, copies }).toEqual({
      written: ['select 1'],
      copies: ['copied'],
    });
    expect(container.querySelector('svg.lucide-check')).toBeInTheDocument();

    act(() => {
      clock.tick(499);
    });

    expect(container.querySelector('svg.lucide-check')).toBeInTheDocument();

    act(() => {
      clock.tick(1);
    });

    expect(container.querySelector('svg.lucide-check')).toBeNull();
    expect(container.querySelector('svg.lucide-copy')).toBeInTheDocument();
  } finally {
    cleanup();
  }
});

/** Runs a click on a page with no Clipboard API. */
const insecurePage = new AsyncLocalStorage<boolean>();
const pageClipboard = navigator.clipboard;
Object.defineProperty(navigator, 'clipboard', {
  configurable: true,
  get: () => (insecurePage.getStore() === true ? undefined : pageClipboard),
});

test('on a page with no Clipboard API, as an insecure origin is, the copy button shows Couldn’t copy to clipboard, keeps its copy icon and gives onError the TypeError (#6473)', async () => {
  const errors: Error[] = [];
  const copies: string[] = [];
  try {
    const { container } = render(
      <ClockProvider clock={createClock()}>
        <Toaster>
          <CodeBlock code="select 1" language="sql">
            <CodeBlockCopyButton
              aria-label="Copy code"
              onCopy={() => void copies.push('copied')}
              onError={(error) => void errors.push(error)}
            />
          </CodeBlock>
        </Toaster>
      </ClockProvider>,
    );

    await insecurePage.run(true, () =>
      userEvent.click(screen.getByRole('button', { name: 'Copy code' })),
    );

    expect(
      await within(
        screen.getByRole('region', { name: 'Notifications' }),
      ).findByText('Couldn’t copy to clipboard'),
    ).toBeInTheDocument();
    expect({
      typeErrors: errors.map((error) => error instanceof TypeError),
      copies,
      copyIcon: container.querySelector('svg.lucide-copy') !== null,
    }).toEqual({ typeErrors: [true], copies: [], copyIcon: true });
  } finally {
    cleanup();
  }
});
