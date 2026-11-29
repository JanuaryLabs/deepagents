import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { toast } from '@zukhruf/shadcn';
import { expect, it } from 'vitest';

it('shows the devtool’s toasts at the top center, and a flick up dismisses one (#6373)', async () => {
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  try {
    await import('./main.tsx');
    await screen.findByRole('region', { name: 'Notifications' });
    act(() => {
      toast.add({ type: 'error', title: 'Could not stop the answer.' });
    });

    const title = await screen.findByText('Could not stop the answer.');
    const item = title.closest<HTMLElement>('[data-slot="toast"]');
    const viewport = title.closest('[data-slot="toast-viewport"]');
    // happy-dom does no layout: the placement classes stand in for the position.
    expect({
      viewport: ['top-4', 'bottom-4'].filter((name) =>
        viewport?.classList.contains(name),
      ),
      toast: ['top-0', 'origin-top', 'bottom-0', 'origin-bottom'].filter(
        (name) => item?.classList.contains(name),
      ),
    }).toEqual({ viewport: ['top-4'], toast: ['top-0', 'origin-top'] });

    if (!item) throw new Error('The toast has no [data-slot="toast"] root.');
    const pointer = { pointerId: 1, pointerType: 'mouse', button: 0 };
    fireEvent.pointerDown(item, { ...pointer, clientX: 200, clientY: 100 });
    fireEvent.pointerMove(item, { ...pointer, clientX: 200, clientY: 95 });
    fireEvent.pointerMove(item, { ...pointer, clientX: 200, clientY: 20 });
    fireEvent.pointerUp(document, { ...pointer, clientX: 200, clientY: 20 });

    await waitFor(() =>
      expect(screen.queryByText('Could not stop the answer.')).toBeNull(),
    );
  } finally {
    root.remove();
  }
  // The test loads the whole app cold: on CI that import alone passed the 5 s default.
}, 15_000);
