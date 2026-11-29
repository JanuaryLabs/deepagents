import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test } from 'vitest';

import { Composer } from '@deepagents/react-input/browser';

import {
  attachFilesWords,
  attachmentsWords,
  editorWords,
  rootWords,
  shortcutsWords,
} from '../testing/english-words.ts';
import { FakeClock } from '../testing/fake-clock.tsx';

const physicalDirectionClass =
  /(?:^|:)!?-?(?:m[lr]|p[lr]|left|right|border-[lr]|rounded-[lr]|rounded-[tb][lr]|text-(?:left|right))(?:-|$)/;

function physicalDirectionClasses(container: HTMLElement) {
  return [...container.querySelectorAll('[class]')].flatMap((element) =>
    (element.getAttribute('class') ?? '')
      .split(/\s+/)
      .filter((token) => physicalDirectionClass.test(token)),
  );
}

test('in a right-to-left page no rendered composer part carries a left or right class (#6224)', async () => {
  const user = userEvent.setup();
  try {
    const { container } = render(
      <div dir="rtl">
        <Composer.Root {...rootWords} onSubmit={() => Promise.resolve()}>
          <Composer.Content>
            <Composer.AttachFiles {...attachFilesWords}>
              Attach
            </Composer.AttachFiles>
            <Composer.Attachments {...attachmentsWords} />
            <Composer.Editor {...editorWords} />
          </Composer.Content>
          <Composer.Shortcuts {...shortcutsWords} />
        </Composer.Root>
      </div>,
      { wrapper: FakeClock },
    );
    const prompt = await screen.findByRole('textbox', {
      name: rootWords.editorAriaLabel,
    });

    await user.click(prompt);
    act(() => {
      fireEvent.keyDown(prompt, { key: '?', code: 'Slash', shiftKey: true });
    });
    const shortcuts = screen.getByRole('dialog', {
      name: 'Keyboard shortcuts',
    });
    const withShortcuts = physicalDirectionClasses(container);
    await user.click(screen.getByRole('button', { name: 'close' }));
    await user.upload(screen.getByLabelText('Attach media files'), [
      new File(['still'], 'still.png', { type: 'image/png' }),
      new File(['clip'], 'clip.mp4', { type: 'video/mp4' }),
    ]);
    const video = screen
      .getByRole('img', { name: '[Video #2]' })
      .querySelector('video');
    if (!video) throw new Error('Missing video preview');
    Object.defineProperty(video, 'duration', { value: 65.2 });
    fireEvent.loadedMetadata(video);

    expect(shortcuts).not.toBeInTheDocument();
    expect(screen.getByText('1:05')).toBeInTheDocument();
    expect([...withShortcuts, ...physicalDirectionClasses(container)]).toEqual(
      [],
    );
  } finally {
    cleanup();
  }
});
