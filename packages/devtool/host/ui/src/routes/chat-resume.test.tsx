import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { Msw } from '@zukhruf/testing/msw';
import { HttpResponse, http } from 'msw';
import { RouterProvider, createMemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';

import { queryClient } from '../app/runtime-data.ts';
import { FakeClock } from '../testing/fake-clock.tsx';
import { Component, loader, shouldRevalidate } from './chat.tsx';

const msw = new Msw();
const sessionId = '6041aaaa-0000-4000-8000-000000000003';
const infoHref = '/zukhruf/v1/info';
const historyHref = '/zukhruf/v1/history';
const api = '/zukhruf/v1/session';
const absolute = (path: string) => new URL(path, location.href).href;
const streamUrl = absolute(`${api}/${sessionId}/stream`);

const question = {
  id: 'message-1',
  role: 'user',
  parts: [{ type: 'text', text: 'Summarize the lab report' }],
};

function runtimeHandlers() {
  return [
    http.get(absolute(infoHref), () =>
      HttpResponse.json({
        capabilities: {
          chat: { href: api },
          history: { href: historyHref },
          events: { href: '/zukhruf/v1/events' },
        },
      }),
    ),
    http.get(absolute(historyHref), () => HttpResponse.json([])),
    http.get(streamUrl, () => new HttpResponse(null, { status: 204 })),
  ];
}

function sessionServing(status: unknown) {
  return http.get(absolute(`${api}/${sessionId}`), () =>
    HttpResponse.json({
      sessionId,
      messages: [question],
      turns: [],
      status,
    }),
  );
}

function openSession() {
  const configuration = document.createElement('meta');
  configuration.name = 'deepagents-zukhruf-info';
  configuration.content = infoHref;
  document.head.append(configuration);
  const router = createMemoryRouter(
    [{ path: '/chat/:sessionId', Component, loader, shouldRevalidate }],
    { initialEntries: [`/chat/${sessionId}`] },
  );
  render(<RouterProvider router={router} />, { wrapper: FakeClock });
  return {
    router,
    /**
     * Unmounts the app and lets React finish the work it still has queued, so
     * React's scheduler is idle when the test ends: the next test's render then
     * starts the scheduler in that test's own async context, and its requests
     * reach its own interception.
     */
    async [Symbol.asyncDispose]() {
      cleanup();
      await act(async () => {});
      configuration.remove();
      queryClient.clear();
    },
  };
}

describe('opening a conversation', () => {
  it('opens a finished conversation without reconnecting to its stream', async () => {
    const runningId = '6041aaaa-0000-4000-8000-000000000004';
    const runningStreamUrl = absolute(`${api}/${runningId}/stream`);
    await using network = msw.intercept(
      ...runtimeHandlers(),
      sessionServing({ type: 'idle' }),
      http.get(absolute(`${api}/${runningId}`), () =>
        HttpResponse.json({
          sessionId: runningId,
          messages: [question],
          turns: [],
          status: { type: 'active', activeFlags: [] },
        }),
      ),
      http.get(runningStreamUrl, () => new HttpResponse(null, { status: 204 })),
    );
    await using session = openSession();

    expect(await screen.findByText('Summarize the lab report')).toBeTruthy();
    // A reconnect starts when a conversation mounts, so one from the finished
    // conversation would arrive before the running conversation's.
    await act(() => session.router.navigate(`/chat/${runningId}`));
    await waitFor(() => {
      expect(network.requests.map((request) => request.url)).toContain(
        runningStreamUrl,
      );
    });
    expect(network.requests.map((request) => request.url)).not.toContain(
      streamUrl,
    );
  });

  it('reconnects to the stream of a conversation whose turn still runs', async () => {
    await using network = msw.intercept(
      ...runtimeHandlers(),
      sessionServing({ type: 'active', activeFlags: [] }),
    );
    await using _ = openSession();

    expect(await screen.findByText('Summarize the lab report')).toBeTruthy();
    await waitFor(() => {
      expect(network.requests.map((request) => request.url)).toContain(
        streamUrl,
      );
    });
  });

  it('says it cannot load a conversation the server does not know', async () => {
    await using _ = msw.intercept(
      ...runtimeHandlers(),
      http.get(absolute(`${api}/${sessionId}`), () =>
        HttpResponse.json(
          {
            cause: {
              code: 'zukhruf/session-not-found',
              detail: `Session ${sessionId} does not exist`,
            },
            error: 'Session not found',
          },
          { status: 404 },
        ),
      ),
    );
    await using __ = openSession();

    expect(
      await screen.findByText('Unable to load this conversation.'),
    ).toBeTruthy();
    expect(screen.queryByLabelText('Rich prompt composer')).toBeNull();
  });
});
