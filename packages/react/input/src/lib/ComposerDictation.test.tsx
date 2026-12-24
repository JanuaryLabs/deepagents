import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { setImmediate } from 'node:timers/promises';
import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  Composer,
  type DictationApi,
  useComposerDictation,
} from '@deepagents/react-input/browser';

import {
  editorWords,
  popupWords,
  rootWords,
  shortcutsWords,
} from '../testing/english-words.ts';
import { FakeClock } from '../testing/fake-clock.tsx';
import { onPlatform } from '../testing/page-platform.ts';

function ReadsDictation() {
  useComposerDictation('ReadsDictation');
  return null;
}

function DictationShortcut() {
  const { state, start } = useComposerDictation('DictationShortcut');
  return (
    <button type="button" onClick={start}>
      {`Shortcut dictation ${state.status}`}
    </button>
  );
}

describe('Composer dictation', () => {
  it('offers no dictation in a browser without a recorder', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    render(
      <Composer.Root
        {...rootWords}
        dictation={{ transcribe: async () => ({ text: 'never heard' }) }}
      >
        <Composer.Editor {...editorWords} />
        <Composer.Toolbar>
          <Composer.Dictate
            render={(props, dictation) => (
              <button {...props}>
                {dictation.status === 'unavailable'
                  ? `Dictation unavailable: ${dictation.reason}`
                  : `Dictation ${dictation.status}`}
              </button>
            )}
          />
        </Composer.Toolbar>
      </Composer.Root>,
      { wrapper: FakeClock },
    );

    const dictate = await screen.findByRole('button', {
      name: 'Dictation unavailable: unsupported',
    });
    expect(dictate).toBeDisabled();
    expect(dictate).toHaveAttribute('data-status', 'unavailable');
  });

  it('ignores a host start in a browser without a recorder', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    const rejections: unknown[] = [];
    const recordRejection = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', recordRejection);
    try {
      render(
        <Composer.Root
          {...rootWords}
          dictation={{ transcribe: async () => ({ text: 'never heard' }) }}
        >
          <Composer.Editor {...editorWords} />
          <Composer.Toolbar>
            <DictationShortcut />
          </Composer.Toolbar>
        </Composer.Root>,
        { wrapper: FakeClock },
      );

      await user.click(
        await screen.findByRole('button', {
          name: 'Shortcut dictation unavailable',
        }),
      );
      await setImmediate();

      expect(rejections).toEqual([]);
      expect(
        screen.getByRole('button', { name: 'Shortcut dictation unavailable' }),
      ).toBeInTheDocument();
    } finally {
      process.off('unhandledRejection', recordRejection);
    }
  });

  it.each([
    ['Composer.Dictate', <Composer.Dictate key="dictate" />],
    ['Composer.CancelDictation', <Composer.CancelDictation key="cancel" />],
    ['ReadsDictation', <ReadsDictation key="hook" />],
  ])('%s needs the dictation of Composer.Root', (name, part) => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    expect(() =>
      render(
        <Composer.Root {...rootWords}>
          <Composer.Editor {...editorWords} />
          <Composer.Toolbar>{part}</Composer.Toolbar>
        </Composer.Root>,
        { wrapper: FakeClock },
      ),
    ).toThrow(`${name} needs the dictation prop of Composer.Root.`);
  });

  it('gives the same dictation api as a plain field', () => {
    expectTypeOf<
      ReturnType<typeof useComposerDictation>
    >().toEqualTypeOf<DictationApi>();
  });

  it('closes its popups on Esc before dictation, and lets Esc through when nothing is open', () =>
    onPlatform('MacIntel', async () => {
      using stack = new DisposableStack();
      stack.defer(cleanup);
      const user = userEvent.setup();
      const reached: boolean[] = [];

      render(
        <div
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              reached.push(event.defaultPrevented);
            }
          }}
        >
          <Composer.Root
            {...rootWords}
            dictation={{ transcribe: async () => ({ text: 'never heard' }) }}
          >
            <Composer.Trigger trigger="/">
              <Composer.Command
                id="cmd-review"
                value="review"
                label="Review"
                detail="Review the current prompt"
              />
            </Composer.Trigger>
            <Composer.Popup {...popupWords} />
            <Composer.Editor {...editorWords} />
            <Composer.Shortcuts {...shortcutsWords} />
          </Composer.Root>
        </div>,
        { wrapper: FakeClock },
      );
      const prompt = screen.getByRole('textbox', {
        name: rootWords.editorAriaLabel,
      });

      await user.click(prompt);
      await user.keyboard('/rev');
      await waitFor(() => {
        expect(
          screen.getByRole('listbox', { name: popupWords.listboxLabel }),
        ).toBeInTheDocument();
      });
      await user.keyboard('{Escape}');
      expect(
        screen.queryByRole('listbox', { name: popupWords.listboxLabel }),
      ).not.toBeInTheDocument();

      await user.keyboard('{Control>}a{/Control}{Backspace}?');
      expect(
        screen.getByRole('dialog', { name: shortcutsWords.heading }),
      ).toBeInTheDocument();
      await user.keyboard('{Escape}');
      expect(
        screen.queryByRole('dialog', { name: shortcutsWords.heading }),
      ).not.toBeInTheDocument();

      await user.keyboard('{Escape}');
      expect(reached).toEqual([true, true, false]);
    }));
});
