import { cleanup, render, screen } from '@testing-library/react';
import { Msw } from '@zukhruf/testing/msw';
import { HttpResponse, http } from 'msw';
import { expect, it } from 'vitest';

import type { ZukhrufHistoryItem } from '@deepagents/react-genai';

import { TracesView } from './view.tsx';

const msw = new Msw();
const tracesHref = '/zukhruf/v1/traces';

it('heads the traces of a conversation with no title by its preview', async () => {
  const conversation: ZukhrufHistoryItem = {
    chatId: '9d1f5c40-f250-4aa9-8979-2e0ef4fc2c15',
    userId: 'user-1',
    preview: 'What does the lab report say about potassium?',
    createdAt: 1,
    updatedAt: 2,
    messageCount: 1,
    status: { type: 'idle' },
  };
  await using _ = msw.intercept(
    http.get(
      new URL(`${tracesHref}/${conversation.chatId}`, location.href).href,
      () => HttpResponse.json([]),
    ),
  );
  try {
    render(
      <TracesView
        conversation={conversation}
        href={tracesHref}
        onTraceId={() => undefined}
      />,
    );

    expect(
      await screen.findByRole('heading', {
        level: 2,
        name: 'What does the lab report say about potassium?',
      }),
    ).toBeTruthy();
    expect(
      screen.queryByRole('heading', { level: 2, name: conversation.chatId }),
    ).toBeNull();
  } finally {
    cleanup();
  }
});
