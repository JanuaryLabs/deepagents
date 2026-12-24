import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AsyncLocalStorage } from 'node:async_hooks';

/** Each click hears only the writes it set off, so the page's clipboard is replaced once. */
const writes = new AsyncLocalStorage<string[]>();
Object.defineProperty(navigator, 'clipboard', {
  configurable: true,
  value: {
    writeText: (text: string) => {
      writes.getStore()?.push(text);
      return Promise.resolve();
    },
  },
});

/** Clicks the button and gives each text the click wrote to the clipboard, in order. */
export async function clipboardWritesOnClick(button: string) {
  const written: string[] = [];
  await writes.run(written, () =>
    userEvent.click(screen.getByRole('button', { name: button })),
  );
  return written;
}
