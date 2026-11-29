import { cleanup, render, screen } from '@testing-library/react';
import type { UIMessage } from 'ai';
import { expect, test } from 'vitest';

import { CompactMessages, UserMessageContent } from '@deepagents/react-genai';

const dataUrl = `data:image/png;base64,${'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB'.repeat(40)}`;

const message: UIMessage = {
  id: 'user-1',
  role: 'user',
  parts: [{ type: 'text', text: dataUrl }],
};

// happy-dom lays nothing out, so the wrapping utility on the bubble is what the test can observe.
test.each([
  {
    name: 'CompactMessages.UserBubble',
    ui: (
      <CompactMessages.Root messages={[message]} status="ready">
        <CompactMessages.List>
          <CompactMessages.Item message={message} index={0}>
            <CompactMessages.UserBubble />
          </CompactMessages.Item>
        </CompactMessages.List>
      </CompactMessages.Root>
    ),
  },
  { name: 'UserMessageContent', ui: <UserMessageContent message={message} /> },
])('$name wraps a long unbroken string inside the bubble (#6482)', ({ ui }) => {
  using stack = new DisposableStack();
  stack.defer(cleanup);
  render(ui);

  expect(screen.getByText(dataUrl).closest('.break-words')).not.toBeNull();
});
