import { act } from '@testing-library/react';
import type { MswInterception } from '@zukhruf/testing/msw';
import { HttpResponse, http } from 'msw';
import { setImmediate } from 'node:timers/promises';

/**
 * Sends one more request and waits for its answer. Each request the page sent
 * before it has then reached its handler, and React has drawn what the answers
 * set off, so a request or a word that is still absent was never on its way.
 */
export async function laterRequestAnswered({ server }: MswInterception) {
  const probe = new URL('/later-request', location.href).href;
  server.use(http.get(probe, () => new HttpResponse(null, { status: 204 })));
  await act(async () => {
    await fetch(probe);
    await setImmediate();
  });
}
