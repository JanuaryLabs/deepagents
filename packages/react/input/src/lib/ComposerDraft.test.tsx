import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { Composer, clearStoredDrafts } from '@deepagents/react-input/browser';

import { editorWords, rootWords } from '../testing/english-words.ts';
import { FakeClock } from '../testing/fake-clock.tsx';

function DraftScenario({
  draftKey,
  send = () => Promise.resolve(),
}: {
  draftKey: string;
  send?: () => Promise<unknown>;
}) {
  return (
    <Composer.Root {...rootWords} draftKey={draftKey} onSubmit={() => send()}>
      <Composer.Content>
        <Composer.Editor {...editorWords} />
      </Composer.Content>
    </Composer.Root>
  );
}

function promptElement() {
  return screen.getByRole('textbox', {
    name: /rich prompt composer/i,
  });
}

/** The prompt of the draft stored under `draftKey`; `undefined` when none is stored. */
function storedPrompt(draftKey: string): unknown {
  const stored: unknown = JSON.parse(
    localStorage.getItem(`composer-draft:v1:${draftKey}`) ?? 'null',
  );
  return typeof stored === 'object' &&
    stored !== null &&
    'persistedPrompt' in stored
    ? stored.persistedPrompt
    : undefined;
}

describe('Composer.Root draftKey', () => {
  it('restores the persisted draft after a remount', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    try {
      localStorage.clear();
      const user = userEvent.setup();
      const first = render(<DraftScenario draftKey="chat-1" />, {
        wrapper: FakeClock,
      });
      await user.click(promptElement());
      await user.keyboard('hello draft');
      first.unmount();

      render(<DraftScenario draftKey="chat-1" />, { wrapper: FakeClock });

      expect(promptElement()).toHaveTextContent('hello draft');
    } finally {
      localStorage.clear();
    }
  });

  it('keeps drafts isolated per key', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    try {
      localStorage.clear();
      const user = userEvent.setup();
      const first = render(<DraftScenario draftKey="chat-1" />, {
        wrapper: FakeClock,
      });
      await user.click(promptElement());
      await user.keyboard('first');
      first.unmount();

      const second = render(<DraftScenario draftKey="chat-2" />, {
        wrapper: FakeClock,
      });
      expect(promptElement()).not.toHaveTextContent('first');
      await user.click(promptElement());
      await user.keyboard('second');
      second.unmount();

      render(<DraftScenario draftKey="chat-1" />, { wrapper: FakeClock });

      expect(promptElement()).toHaveTextContent('first');
      expect(promptElement()).not.toHaveTextContent('second');
    } finally {
      localStorage.clear();
    }
  });

  it('switches drafts when the key changes without a host remount', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    try {
      localStorage.clear();
      const user = userEvent.setup();
      const view = render(<DraftScenario draftKey="chat-1" />, {
        wrapper: FakeClock,
      });
      await user.click(promptElement());
      await user.keyboard('first');

      view.rerender(<DraftScenario draftKey="chat-2" />);
      expect(promptElement()).not.toHaveTextContent('first');
      await user.click(promptElement());
      await user.keyboard('second');

      view.rerender(<DraftScenario draftKey="chat-1" />);

      expect(promptElement()).toHaveTextContent('first');
    } finally {
      localStorage.clear();
    }
  });

  it('clears the stored draft when the editor is emptied', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    try {
      localStorage.clear();
      const user = userEvent.setup();
      render(<DraftScenario draftKey="chat-1" />, { wrapper: FakeClock });
      await user.click(promptElement());
      await user.keyboard('temporary');
      expect(localStorage.length).toBe(1);

      await user.keyboard('{Control>}a{/Control}{Backspace}');

      expect(localStorage.length).toBe(0);
    } finally {
      localStorage.clear();
    }
  });

  it('clears the stored draft when a submission returns no promise', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    try {
      localStorage.clear();
      const user = userEvent.setup();
      render(
        <Composer.Root
          {...rootWords}
          draftKey="chat-1"
          onSubmit={() => undefined}
        >
          <Composer.Content>
            <Composer.Editor {...editorWords} />
          </Composer.Content>
        </Composer.Root>,
        { wrapper: FakeClock },
      );
      await user.click(promptElement());
      await user.keyboard('fire and forget');
      expect(localStorage.length).toBe(1);

      await user.keyboard('{Enter}');

      await waitFor(() => expect(localStorage.length).toBe(0));
    } finally {
      localStorage.clear();
    }
  });

  it('keeps the stored draft until the send settles and clears it on success', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    try {
      localStorage.clear();
      const user = userEvent.setup();
      const { promise, resolve } = Promise.withResolvers<undefined>();
      render(<DraftScenario draftKey="chat-1" send={() => promise} />, {
        wrapper: FakeClock,
      });
      await user.click(promptElement());
      await user.keyboard('mid flight');
      await user.keyboard('{Enter}');

      expect(promptElement()).not.toHaveTextContent('mid flight');
      expect(localStorage.length).toBe(1);

      await act(async () => resolve(undefined));

      await waitFor(() => expect(localStorage.length).toBe(0));
    } finally {
      localStorage.clear();
    }
  });

  it('keeps the draft typed during a send stored when that send succeeds (#6470)', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    try {
      localStorage.clear();
      const user = userEvent.setup();
      const { promise, resolve } = Promise.withResolvers<undefined>();
      render(<DraftScenario draftKey="chat-1" send={() => promise} />, {
        wrapper: FakeClock,
      });
      await user.click(promptElement());
      await user.keyboard('first question');
      await user.keyboard('{Enter}');
      await user.keyboard('typed meanwhile');
      await waitFor(() =>
        expect(localStorage.getItem('composer-draft:v1:chat-1')).toContain(
          'typed meanwhile',
        ),
      );

      await act(async () => resolve(undefined));

      expect({
        editor: promptElement().textContent,
        stored: storedPrompt('chat-1'),
      }).toEqual({ editor: 'typed meanwhile', stored: 'typed meanwhile' });
    } finally {
      localStorage.clear();
    }
  });

  it('stores a send that rejects after unmount, and a remount shows it (#6470)', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    try {
      localStorage.clear();
      const user = userEvent.setup();
      const { promise, reject } = Promise.withResolvers<never>();
      const first = render(
        <DraftScenario draftKey="chat-1" send={() => promise} />,
        { wrapper: FakeClock },
      );
      await user.click(promptElement());
      await user.keyboard('will fail');
      await user.keyboard('{Enter}');
      await user.keyboard('x');
      await waitFor(() =>
        expect(localStorage.getItem('composer-draft:v1:chat-1')).toContain(
          '"x"',
        ),
      );
      await user.keyboard('{Backspace}');
      first.unmount();

      await act(async () => reject(new Error('offline')));
      render(<DraftScenario draftKey="chat-1" />, { wrapper: FakeClock });

      expect(promptElement().textContent).toBe('will fail');
    } finally {
      localStorage.clear();
    }
  });

  it('restores the draft into the editor and focuses it when the send fails', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    try {
      localStorage.clear();
      const user = userEvent.setup();
      const { promise, reject } = Promise.withResolvers<never>();
      render(<DraftScenario draftKey="chat-1" send={() => promise} />, {
        wrapper: FakeClock,
      });
      await user.click(promptElement());
      await user.keyboard('will fail');
      await user.keyboard('{Enter}');
      expect(promptElement()).not.toHaveTextContent('will fail');

      await act(async () => reject(new Error('offline')));

      await waitFor(() =>
        expect(promptElement()).toHaveTextContent('will fail'),
      );
      expect(promptElement()).toHaveFocus();
      expect(localStorage.length).toBe(1);
    } finally {
      localStorage.clear();
    }
  });

  it('persists the text without pretending an unpersistable attachment survived', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    try {
      localStorage.clear();
      const user = userEvent.setup();
      const first = render(<DraftScenario draftKey="chat-1" />, {
        wrapper: FakeClock,
      });
      await user.type(promptElement(), 'describe this ');
      fireEvent.paste(promptElement(), {
        clipboardData: {
          files: [new File(['png'], 'clipboard.png', { type: 'image/png' })],
          getData: () => '',
        },
      });
      await waitFor(() =>
        expect(localStorage.getItem('composer-draft:v1:chat-1')).toContain(
          'describe this',
        ),
      );
      const stored = localStorage.getItem('composer-draft:v1:chat-1');
      expect(stored).not.toContain('[Image #1]');
      expect(stored).not.toContain('clipboard.png');
      first.unmount();

      render(<DraftScenario draftKey="chat-1" />, { wrapper: FakeClock });
      expect(promptElement()).toHaveTextContent('describe this');
      expect(promptElement()).not.toHaveTextContent('[Image #1]');
      expect(
        screen.queryByRole('list', { name: 'Attached files' }),
      ).not.toBeInTheDocument();
    } finally {
      localStorage.clear();
    }
  });

  it('ignores corrupted or foreign stored values', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    try {
      localStorage.clear();
      const user = userEvent.setup();
      const seeded = render(<DraftScenario draftKey="chat-1" />, {
        wrapper: FakeClock,
      });
      await user.click(promptElement());
      await user.keyboard('about to corrupt');
      const [storageKey] = Object.keys(localStorage);
      if (!storageKey) throw new Error('Expected persisted draft key');
      seeded.unmount();

      localStorage.setItem(storageKey, '{not json');
      const corrupted = render(<DraftScenario draftKey="chat-1" />, {
        wrapper: FakeClock,
      });
      expect(promptElement()).not.toHaveTextContent('about to corrupt');
      corrupted.unmount();

      localStorage.setItem(storageKey, JSON.stringify({ foo: 1 }));
      render(<DraftScenario draftKey="chat-1" />, { wrapper: FakeClock });

      expect(promptElement()).not.toHaveTextContent('about to corrupt');
    } finally {
      localStorage.clear();
    }
  });
});

describe('clearStoredDrafts', () => {
  it('removes the stored draft of every draftKey', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    try {
      localStorage.clear();
      const user = userEvent.setup();
      const first = render(<DraftScenario draftKey="chat-1" />, {
        wrapper: FakeClock,
      });
      await user.click(promptElement());
      await user.keyboard('patient one');
      first.unmount();
      const second = render(<DraftScenario draftKey="chat-2" />, {
        wrapper: FakeClock,
      });
      await user.click(promptElement());
      await user.keyboard('patient two');
      second.unmount();

      clearStoredDrafts();
      const remountFirst = render(<DraftScenario draftKey="chat-1" />, {
        wrapper: FakeClock,
      });
      const firstText = promptElement().textContent;
      remountFirst.unmount();
      render(<DraftScenario draftKey="chat-2" />, { wrapper: FakeClock });

      expect({ firstText, secondText: promptElement().textContent }).toEqual({
        firstText: '',
        secondText: '',
      });
    } finally {
      localStorage.clear();
    }
  });

  it('leaves storage keys that are not drafts alone', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    try {
      localStorage.clear();
      const user = userEvent.setup();
      localStorage.setItem('host-theme', 'dark');
      const view = render(<DraftScenario draftKey="chat-1" />, {
        wrapper: FakeClock,
      });
      await user.click(promptElement());
      await user.keyboard('patient');
      view.unmount();

      clearStoredDrafts();

      expect(Object.entries(localStorage)).toEqual([['host-theme', 'dark']]);
    } finally {
      localStorage.clear();
    }
  });

  it('empties a mounted composer, so reset does not bring the draft back, and stores what is typed after', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    try {
      localStorage.clear();
      const user = userEvent.setup();
      const seeded = render(<DraftScenario draftKey="chat-1" />, {
        wrapper: FakeClock,
      });
      await user.click(promptElement());
      await user.keyboard('read at mount');
      seeded.unmount();
      render(
        <Composer.Root
          {...rootWords}
          draftKey="chat-1"
          onSubmit={() => undefined}
        >
          <Composer.Content>
            <Composer.Editor {...editorWords} />
          </Composer.Content>
          <Composer.Reset>Reset</Composer.Reset>
        </Composer.Root>,
        { wrapper: FakeClock },
      );
      await user.click(promptElement());
      await user.keyboard(' and typed');

      act(() => clearStoredDrafts());
      const afterClear = {
        editor: promptElement().textContent,
        stored: localStorage.getItem('composer-draft:v1:chat-1'),
      };
      await user.click(screen.getByRole('button', { name: 'Reset' }));
      const afterReset = promptElement().textContent;
      await user.click(promptElement());
      await user.keyboard('next user');

      expect({
        afterClear,
        afterReset,
        stored: storedPrompt('chat-1'),
      }).toEqual({
        afterClear: { editor: '', stored: null },
        afterReset: '',
        stored: 'next user',
      });
    } finally {
      localStorage.clear();
    }
  });

  it('does not store a send that rejects after the drafts were cleared', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    try {
      localStorage.clear();
      const user = userEvent.setup();
      const { promise, reject } = Promise.withResolvers<never>();
      const first = render(
        <DraftScenario draftKey="chat-1" send={() => promise} />,
        { wrapper: FakeClock },
      );
      await user.click(promptElement());
      await user.keyboard('patient text');
      await user.keyboard('{Enter}');
      first.unmount();

      clearStoredDrafts();
      await act(async () => reject(new Error('offline')));
      const stored = localStorage.getItem('composer-draft:v1:chat-1');
      render(<DraftScenario draftKey="chat-1" />, { wrapper: FakeClock });

      expect({ stored, editor: promptElement().textContent }).toEqual({
        stored: null,
        editor: '',
      });
    } finally {
      localStorage.clear();
    }
  });

  it('does not give a send that rejects after the clear back to the mounted composer', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    try {
      localStorage.clear();
      const user = userEvent.setup();
      const { promise, reject } = Promise.withResolvers<never>();
      render(<DraftScenario draftKey="chat-1" send={() => promise} />, {
        wrapper: FakeClock,
      });
      await user.click(promptElement());
      await user.keyboard('patient text');
      await user.keyboard('{Enter}');

      act(() => clearStoredDrafts());
      await act(async () => reject(new Error('offline')));

      expect({
        editor: promptElement().textContent,
        stored: localStorage.getItem('composer-draft:v1:chat-1'),
      }).toEqual({ editor: '', stored: null });
    } finally {
      localStorage.clear();
    }
  });

  it('does not let a send that succeeds after the clear remove a draft typed since', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    try {
      localStorage.clear();
      const user = userEvent.setup();
      const { promise, resolve } = Promise.withResolvers<undefined>();
      const first = render(
        <DraftScenario draftKey="chat-1" send={() => promise} />,
        { wrapper: FakeClock },
      );
      await user.click(promptElement());
      await user.keyboard('patient text');
      await user.keyboard('{Enter}');
      first.unmount();
      clearStoredDrafts();
      render(<DraftScenario draftKey="chat-1" />, { wrapper: FakeClock });
      await user.click(promptElement());
      await user.keyboard('next user');

      await act(async () => resolve(undefined));

      expect(storedPrompt('chat-1')).toBe('next user');
    } finally {
      localStorage.clear();
    }
  });

  it('gives a send made after the clear back when it rejects', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    try {
      localStorage.clear();
      const user = userEvent.setup();
      const { promise, reject } = Promise.withResolvers<never>();
      render(<DraftScenario draftKey="chat-1" send={() => promise} />, {
        wrapper: FakeClock,
      });
      clearStoredDrafts();
      await user.click(promptElement());
      await user.keyboard('after sign-in');
      await user.keyboard('{Enter}');

      await act(async () => reject(new Error('offline')));

      expect({
        editor: promptElement().textContent,
        stored: storedPrompt('chat-1'),
      }).toEqual({ editor: 'after sign-in', stored: 'after sign-in' });
    } finally {
      localStorage.clear();
    }
  });
});
