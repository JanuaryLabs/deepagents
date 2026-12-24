import { Popover } from '@base-ui/react/popover';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  Dictation,
  type DictationApi,
  type DictationEnd,
  type DictationOptions,
  type DictationState,
  insertTranscript,
  useDictationContext,
} from '@deepagents/react-input/browser';

import { onPlatform } from '../testing/page-platform.ts';

function ReadsDictation() {
  useDictationContext('ReadsDictation');
  return null;
}

function fieldWithCursor(value: string, cursor: number) {
  const form = document.createElement('form');
  const field = document.createElement('textarea');
  form.append(field);
  document.body.append(form);
  field.value = value;
  field.setSelectionRange(cursor, cursor);
  const inputs: string[] = [];
  form.addEventListener('input', () => {
    inputs.push(field.value);
  });
  return { field, inputs, [Symbol.dispose]: () => form.remove() };
}

describe('Dictation without a composer', () => {
  it('offers no dictation in a browser without a recorder', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    render(
      <Dictation.Root
        transcribe={async () => ({ text: 'never heard' })}
        onTranscript={() => undefined}
      >
        <textarea aria-label="Anything else relevant?" />
        <Dictation.Toggle
          render={(props, dictation) => (
            <button {...props}>
              {dictation.status === 'unavailable'
                ? `Dictation unavailable: ${dictation.reason}`
                : `Dictation ${dictation.status}`}
            </button>
          )}
        />
        <Dictation.Cancel render={<button>Cancel dictation</button>} />
      </Dictation.Root>,
    );

    const toggle = await screen.findByRole('button', {
      name: 'Dictation unavailable: unsupported',
    });
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute('data-status', 'unavailable');
    expect(
      screen.getByRole('button', { name: 'Cancel dictation' }),
    ).toBeDisabled();
  });

  it("keeps a host's focusableWhenDisabled on the toggle it cannot use", async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    render(
      <Dictation.Root
        transcribe={async () => ({ text: 'never heard' })}
        onTranscript={() => undefined}
      >
        <textarea aria-label="Anything else relevant?" />
        <Dictation.Toggle
          focusableWhenDisabled
          render={<button>Dictate</button>}
        />
      </Dictation.Root>,
    );

    const toggle = await screen.findByRole('button', { name: 'Dictate' });
    expect(toggle).toHaveAttribute('data-status', 'unavailable');
    expect(toggle).not.toHaveAttribute('disabled');
    expect(toggle).toHaveAttribute('aria-disabled', 'true');
  });

  it.each([
    ['Dictation.Toggle', <Dictation.Toggle key="toggle" />],
    ['Dictation.Cancel', <Dictation.Cancel key="cancel" />],
    ['ReadsDictation', <ReadsDictation key="hook" />],
  ])('%s needs Dictation.Root', (name, part) => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    expect(() => render(part)).toThrow(
      `${name} must be used inside Dictation.Root.`,
    );
  });
});

describe('Dictation ends and keys', () => {
  it('ends with insert or send, and a finishing dictation carries its end', () => {
    expectTypeOf<DictationOptions['onTranscript']>().toEqualTypeOf<
      (text: string, end: DictationEnd) => void
    >();
    expectTypeOf<DictationApi['stop']>().toEqualTypeOf<
      (end: DictationEnd) => void
    >();
    expectTypeOf<
      Extract<DictationState, { status: 'finishing' }>
    >().toEqualTypeOf<{ status: 'finishing'; end: DictationEnd }>();
    // @ts-expect-error a finishing dictation always says how it ends
    const finishing: DictationState = { status: 'finishing' };
    expect(finishing.status).toBe('finishing');
  });

  it('renders a div around the field and its parts', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    render(
      <Dictation.Root
        className="note-dictation"
        transcribe={async () => ({ text: 'never heard' })}
        onTranscript={() => undefined}
      >
        <textarea aria-label="Note" />
      </Dictation.Root>,
    );

    const field = screen.getByRole('textbox', { name: 'Note' });
    const root = field.parentElement;
    expect(root).toBeInstanceOf(HTMLDivElement);
    expect(root).toHaveAttribute('data-slot', 'dictation');
    expect(root).toHaveClass('note-dictation');
  });

  it('lets Esc and the dictation shortcut through while no dictation runs', () =>
    onPlatform('MacIntel', () => {
      using stack = new DisposableStack();
      stack.defer(cleanup);
      const reached: Array<{ key: string; defaultPrevented: boolean }> = [];

      render(
        <div
          onKeyDown={(event) => {
            reached.push({
              key: event.key,
              defaultPrevented: event.defaultPrevented,
            });
          }}
        >
          <Dictation.Root
            transcribe={async () => ({ text: 'never heard' })}
            onTranscript={() => undefined}
          >
            <textarea aria-label="Note" />
          </Dictation.Root>
        </div>,
      );
      const field = screen.getByRole('textbox', { name: 'Note' });
      fireEvent.keyDown(field, { key: 'Escape', code: 'Escape' });
      fireEvent.keyDown(field, {
        key: 'D',
        code: 'KeyD',
        ctrlKey: true,
        shiftKey: true,
      });

      expect(reached).toEqual([
        { key: 'Escape', defaultPrevented: false },
        { key: 'D', defaultPrevented: false },
      ]);
    }));

  it('lets a popup inside it close on Esc while no dictation runs', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const user = userEvent.setup();

    render(
      <Dictation.Root
        transcribe={async () => ({ text: 'never heard' })}
        onTranscript={() => undefined}
      >
        <Popover.Root defaultOpen>
          <Popover.Portal>
            <Popover.Positioner>
              <Popover.Popup aria-label="Add a note">
                <textarea aria-label="Note" />
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      </Dictation.Root>,
    );
    expect(
      screen.getByRole('dialog', { name: 'Add a note' }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('textbox', { name: 'Note' }));
    await user.keyboard('{Escape}');

    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: 'Add a note' }),
      ).not.toBeInTheDocument();
    });
  });

  it('names the shortcut ⌃⇧D on its toggle on macOS', () =>
    onPlatform('MacIntel', () => {
      using stack = new DisposableStack();
      stack.defer(cleanup);

      render(
        <Dictation.Root
          transcribe={async () => ({ text: 'never heard' })}
          onTranscript={() => undefined}
        >
          <Dictation.Toggle render={<button>Dictate</button>} />
        </Dictation.Root>,
      );

      expect(screen.getByRole('button', { name: 'Dictate' })).toHaveAttribute(
        'aria-keyshortcuts',
        'Control+Shift+D',
      );
    }));

  it.each(['Win32', 'Linux x86_64'])('binds no shortcut on %s', (platform) =>
    onPlatform(platform, () => {
      using stack = new DisposableStack();
      stack.defer(cleanup);

      render(
        <Dictation.Root
          transcribe={async () => ({ text: 'never heard' })}
          onTranscript={() => undefined}
        >
          <Dictation.Toggle render={<button>Dictate</button>} />
        </Dictation.Root>,
      );

      expect(
        screen.getByRole('button', { name: 'Dictate' }),
      ).not.toHaveAttribute('aria-keyshortcuts');
    }),
  );
});

describe('insertTranscript', () => {
  it('puts the text at the cursor, with a space after a word', () => {
    using fixture = fieldWithCursor('Fever and cough', 9);

    insertTranscript(fixture.field, 'a dry');

    expect(fixture.field.value).toBe('Fever and a dry cough');
    expect(fixture.inputs).toEqual(['Fever and a dry cough']);
  });

  it('adds no space after whitespace', () => {
    using fixture = fieldWithCursor('Fever ', 6);

    insertTranscript(fixture.field, 'and cough');

    expect(fixture.field.value).toBe('Fever and cough');
  });

  it('adds no space at the start of an empty field', () => {
    using fixture = fieldWithCursor('', 0);

    insertTranscript(fixture.field, '  Fever since Monday  ');

    expect(fixture.field.value).toBe('Fever since Monday');
  });

  it('inserts nothing for an empty transcript', () => {
    using fixture = fieldWithCursor('Fever', 5);

    insertTranscript(fixture.field, '   ');

    expect(fixture.field.value).toBe('Fever');
    expect(fixture.inputs).toEqual([]);
  });
});
