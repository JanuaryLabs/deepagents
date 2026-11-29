import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { Msw } from '@zukhruf/testing/msw';
import { HttpResponse, http } from 'msw';
import { RouterProvider, createMemoryRouter } from 'react-router';
import { expect, it } from 'vitest';

import {
  type ZukhrufCapabilities,
  ZukhrufChatTransport,
  type ZukhrufHistoryItem,
} from '@deepagents/react-genai';

import { AppLayout, loader as layoutLoader } from '../app/layout.tsx';
import { queryClient } from '../app/runtime-data.ts';
import { HistoryRoute, loader as historyLoader } from './history.tsx';

const sessionId = '9d1f5c40-f250-4aa9-8979-2e0ef4fc2c15';
const eventsHref = '/zukhruf/v1/events';

const msw = new Msw();
const absolute = (path: string) => new URL(path, location.href).href;

/** Serves `GET /events` as SSE streams the test writes to, one per connect. */
function eventStream() {
  const connects: {
    signal: AbortSignal;
    stream: ReadableStreamDefaultController<Uint8Array>;
  }[] = [];
  const handler = http.get(absolute(eventsHref), ({ request }) => {
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        connects.push({ signal: request.signal, stream });
        request.signal.addEventListener('abort', () => stream.close(), {
          once: true,
        });
      },
    });
    return new HttpResponse(body, {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const encoder = new TextEncoder();
  return {
    handler,
    async opened() {
      await waitFor(() => expect(connects).toHaveLength(1));
      const [{ signal, stream }] = connects;
      return {
        signal,
        emit(event: unknown) {
          stream.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        },
      };
    },
  };
}

/** Resolves once every event emitted before it has reached the layout. */
async function delivered(source: { emit(event: unknown): void }) {
  const marker = ['schedules', 'tasks', 'delivered'];
  queryClient.setQueryData(marker, []);
  act(() =>
    source.emit({ type: 'change', resource: 'schedule-task', id: 'marker' }),
  );
  await waitFor(() =>
    expect(queryClient.getQueryState(marker)?.isInvalidated).toBe(true),
  );
}

const record: ZukhrufHistoryItem = {
  chatId: sessionId,
  userId: 'user-1',
  title: 'Research market',
  createdAt: 1,
  updatedAt: 2,
  messageCount: 3,
  status: { type: 'idle' as const },
};

function renderHistory(
  capabilities: ZukhrufCapabilities,
  historyItem: ZukhrufHistoryItem = record,
) {
  let layoutLoads = 0;
  const transport = new ZukhrufChatTransport({ capabilities });
  const router = createMemoryRouter(
    [
      {
        path: '/',
        Component: AppLayout,
        loader: () => {
          layoutLoads++;
          return {
            transport,
            history: [historyItem],
            historyError: false,
          };
        },
        children: [
          {
            path: 'history/:userId?/:chatId?',
            Component: HistoryRoute,
            loader: () => ({ conversation: historyItem }),
          },
        ],
      },
    ],
    { initialEntries: [`/history/${record.userId}/${sessionId}`] },
  );
  return {
    ...render(<RouterProvider router={router} />),
    layoutLoads: () => layoutLoads,
  };
}

it('follows the live conversation status in the run list and the conversation badge', async () => {
  const events = eventStream();
  await using _ = msw.intercept(events.handler);
  try {
    const view = renderHistory({
      chat: { href: '/zukhruf/v1/session' },
      history: { href: '/zukhruf/v1/history' },
      events: { href: eventsHref },
    });

    expect(await screen.findByText('idle')).toBeTruthy();
    expect(screen.getByLabelText('idle')).toBeTruthy();
    const source = await events.opened();

    act(() =>
      source.emit({
        type: 'change',
        resource: 'conversation',
        id: sessionId,
        status: { type: 'active', activeFlags: [] },
      }),
    );
    expect(await screen.findByText('active')).toBeTruthy();
    expect(
      screen.getByLabelText('Active').classList.contains('animate-spin'),
    ).toBe(false);

    act(() =>
      source.emit({
        type: 'change',
        resource: 'conversation',
        id: sessionId,
        status: { type: 'active', activeFlags: ['waitingOnApproval'] },
      }),
    );
    expect(await screen.findByText('approval')).toBeTruthy();
    expect(screen.getByLabelText('Waiting on approval')).toBeTruthy();

    act(() =>
      source.emit({
        type: 'change',
        resource: 'conversation',
        id: sessionId,
        status: { type: 'active', activeFlags: ['waitingOnUserInput'] },
      }),
    );
    expect(await screen.findByText('input')).toBeTruthy();
    expect(screen.getByLabelText('Waiting on user input')).toBeTruthy();

    act(() =>
      source.emit({
        type: 'change',
        resource: 'conversation',
        id: sessionId,
        status: { type: 'systemError' },
      }),
    );
    expect(await screen.findByText('error')).toBeTruthy();
    expect(screen.getByLabelText('Error')).toBeTruthy();
    await waitFor(() => expect(view.layoutLoads()).toBeGreaterThan(1));

    act(() =>
      source.emit({
        type: 'change',
        resource: 'conversation',
        id: sessionId,
        status: { type: 'idle' },
      }),
    );
    expect(await screen.findByText('idle')).toBeTruthy();
    expect(screen.getByLabelText('idle')).toBeTruthy();

    const loadsBeforeReady = view.layoutLoads();
    act(() => source.emit({ type: 'ready' }));
    await waitFor(() =>
      expect(view.layoutLoads()).toBeGreaterThan(loadsBeforeReady),
    );

    act(() =>
      source.emit({
        type: 'change',
        resource: 'conversation',
        id: sessionId,
        status: { type: 'not-real' },
      }),
    );
    const loadsBeforeMarker = view.layoutLoads();
    act(() => source.emit({ type: 'ready' }));
    await waitFor(() =>
      expect(view.layoutLoads()).toBeGreaterThan(loadsBeforeMarker),
    );
    expect(screen.getByText('idle')).toBeTruthy();

    cleanup();
    expect(source.signal.aborted).toBe(true);
  } finally {
    cleanup();
    queryClient.clear();
  }
});

it.each(['archived', 'unarchived', 'deleted'])(
  'reloads the Runs list when a run is %s elsewhere',
  async (lifecycle) => {
    const events = eventStream();
    await using _ = msw.intercept(events.handler);
    try {
      const view = renderHistory({
        chat: { href: '/zukhruf/v1/session' },
        history: { href: '/zukhruf/v1/history' },
        events: { href: eventsHref },
      });
      await screen.findByText('idle');
      const source = await events.opened();
      const loadsBefore = view.layoutLoads();

      act(() =>
        source.emit({
          type: 'change',
          resource: 'conversation',
          id: sessionId,
          lifecycle,
        }),
      );

      await waitFor(() =>
        expect(view.layoutLoads()).toBeGreaterThan(loadsBefore),
      );
    } finally {
      cleanup();
      queryClient.clear();
    }
  },
);

it('invalidates only the schedule queries named by owner events', async () => {
  const events = eventStream();
  await using _ = msw.intercept(events.handler);
  try {
    const tasksKey = ['schedules', 'tasks', '/zukhruf/v1/schedules'];
    const inboxKey = ['schedules', 'inbox', '/zukhruf/v1/schedules'];
    queryClient.setQueryData(tasksKey, []);
    queryClient.setQueryData(inboxKey, []);
    renderHistory({
      chat: { href: '/zukhruf/v1/session' },
      history: { href: '/zukhruf/v1/history' },
      events: { href: eventsHref },
      schedules: { href: '/zukhruf/v1/schedules' },
    });
    await screen.findByText('idle');
    const source = await events.opened();

    act(() =>
      source.emit({
        type: 'change',
        resource: 'schedule-task',
        id: 'task-1',
      }),
    );
    await waitFor(() =>
      expect(queryClient.getQueryState(tasksKey)?.isInvalidated).toBe(true),
    );
    expect(queryClient.getQueryState(inboxKey)?.isInvalidated).toBe(false);

    queryClient.setQueryData(tasksKey, []);
    act(() =>
      source.emit({
        type: 'change',
        resource: 'schedule-run',
        id: 'run-1',
        taskId: 'task-1',
      }),
    );
    await waitFor(() =>
      expect(queryClient.getQueryState(inboxKey)?.isInvalidated).toBe(true),
    );
    expect(queryClient.getQueryState(tasksKey)?.isInvalidated).toBe(false);
  } finally {
    cleanup();
    queryClient.clear();
  }
});

const infoHref = '/zukhruf/v1/info';
const historyHref = '/zukhruf/v1/history';

function runtimeServing(conversation: () => Record<string, unknown>) {
  const reads = { history: 0 };
  const events = eventStream();
  const handlers = [
    events.handler,
    http.get(absolute(infoHref), () =>
      HttpResponse.json({
        capabilities: {
          chat: { href: '/zukhruf/v1/session' },
          history: { href: historyHref },
          events: { href: eventsHref },
        },
      }),
    ),
    http.get(absolute(historyHref), () => {
      reads.history++;
      return HttpResponse.json([
        {
          chatId: sessionId,
          userId: 'user-1',
          createdAt: 1,
          updatedAt: 2,
          messageCount: 1,
          status: { type: 'idle' },
          ...conversation(),
        },
      ]);
    }),
  ];
  return { handlers, reads, events };
}

function openHistory() {
  const configuration = document.createElement('meta');
  configuration.name = 'deepagents-zukhruf-info';
  configuration.content = infoHref;
  document.head.append(configuration);
  const router = createMemoryRouter(
    [
      {
        path: '/',
        Component: AppLayout,
        loader: layoutLoader,
        children: [
          {
            path: 'history/:userId?/:chatId?',
            Component: HistoryRoute,
            loader: historyLoader,
          },
        ],
      },
    ],
    { initialEntries: [`/history/user-1/${sessionId}`] },
  );
  render(<RouterProvider router={router} />);
  return {
    [Symbol.dispose]() {
      cleanup();
      configuration.remove();
      queryClient.clear();
    },
  };
}

async function expectConversationNamed(name: string) {
  expect(await screen.findByRole('heading', { level: 2, name })).toBeTruthy();
  expect(screen.getByTitle(name)).toBeTruthy();
}

it('names a conversation that has no title by its preview', async () => {
  const runtime = runtimeServing(() => ({
    preview: 'What does the lab report say about potassium?',
  }));
  await using _ = msw.intercept(...runtime.handlers);
  using __ = openHistory();

  await expectConversationNamed(
    'What does the lab report say about potassium?',
  );
  expect(
    screen.queryByRole('heading', { level: 2, name: sessionId }),
  ).toBeNull();
});

it('names a titled conversation by its title, not its preview', async () => {
  const runtime = runtimeServing(() => ({
    title: 'Potassium lab report',
    preview: 'What does the lab report say about potassium?',
  }));
  await using _ = msw.intercept(...runtime.handlers);
  using __ = openHistory();

  await expectConversationNamed('Potassium lab report');
  expect(
    screen.queryByText('What does the lab report say about potassium?'),
  ).toBeNull();
});

it('names a conversation with no title and no preview by its chat id', async () => {
  const runtime = runtimeServing(() => ({}));
  await using _ = msw.intercept(...runtime.handlers);
  using __ = openHistory();

  await expectConversationNamed(sessionId);
});

it('renames the conversation when /events announces its title, and keeps its live status', async () => {
  const stored: { title?: string } = {};
  const runtime = runtimeServing(() => ({
    preview: 'What does the lab report say about potassium?',
    ...stored,
  }));
  await using _ = msw.intercept(...runtime.handlers);
  using __ = openHistory();
  await expectConversationNamed(
    'What does the lab report say about potassium?',
  );
  const source = await runtime.events.opened();
  act(() =>
    source.emit({
      type: 'change',
      resource: 'conversation',
      id: sessionId,
      status: { type: 'active', activeFlags: [] },
    }),
  );
  expect(await screen.findByText('active')).toBeTruthy();

  stored.title = 'Potassium lab report';
  act(() =>
    source.emit({
      type: 'change',
      resource: 'conversation',
      id: sessionId,
      title: 'Potassium lab report',
    }),
  );

  await expectConversationNamed('Potassium lab report');
  expect(screen.getByText('active')).toBeTruthy();
  expect(screen.getByLabelText('Active')).toBeTruthy();
});

it('leaves the conversation as it is when /events announces the title it already has', async () => {
  const runtime = runtimeServing(() => ({ title: 'Potassium lab report' }));
  await using _ = msw.intercept(...runtime.handlers);
  using __ = openHistory();
  await expectConversationNamed('Potassium lab report');
  const source = await runtime.events.opened();
  const readsBefore = runtime.reads.history;

  act(() =>
    source.emit({
      type: 'change',
      resource: 'conversation',
      id: sessionId,
      title: 'Potassium lab report',
    }),
  );
  await delivered(source);

  expect(
    screen.getByRole('heading', { level: 2, name: 'Potassium lab report' }),
  ).toBeTruthy();
  expect(screen.getAllByTitle('Potassium lab report')).toHaveLength(1);
  expect(screen.getByText('idle')).toBeTruthy();
  expect(runtime.reads.history).toBe(readsBefore);
});

const mixedTitleEvents = {
  'a status': { status: { type: 'active', activeFlags: [] } },
  'a child': {
    child: {
      chatId: sessionId,
      treeId: sessionId,
      path: '/researcher',
      parentChatId: sessionId,
      declarationName: 'researcher',
      state: 'running',
      activities: {},
    },
  },
};

it.each(Object.entries(mixedTitleEvents))(
  'ignores a /events title that comes with %s',
  async (_mixed, extra) => {
    const stored: { title?: string } = {};
    const runtime = runtimeServing(() => ({
      preview: 'What does the lab report say about potassium?',
      ...stored,
    }));
    await using _ = msw.intercept(...runtime.handlers);
    using __ = openHistory();
    await expectConversationNamed(
      'What does the lab report say about potassium?',
    );
    const source = await runtime.events.opened();
    const readsBefore = runtime.reads.history;

    stored.title = 'Potassium lab report';
    act(() =>
      source.emit({
        type: 'change',
        resource: 'conversation',
        id: sessionId,
        title: 'Potassium lab report',
        ...extra,
      }),
    );
    await delivered(source);

    expect(runtime.reads.history).toBe(readsBefore);
    expect(
      screen.getByRole('heading', {
        level: 2,
        name: 'What does the lab report say about potassium?',
      }),
    ).toBeTruthy();
    expect(screen.queryByText('Potassium lab report')).toBeNull();
    expect(screen.getByText('idle')).toBeTruthy();
  },
);

it('says runs are unavailable when /history serves a preview that is not text', async () => {
  const runtime = runtimeServing(() => ({
    title: 'Potassium lab report',
    preview: 42,
  }));
  await using _ = msw.intercept(...runtime.handlers);
  using __ = openHistory();

  expect(await screen.findByText('Runs unavailable')).toBeTruthy();
  expect(screen.queryByText('Potassium lab report')).toBeNull();
  expect(screen.queryByRole('heading', { level: 2 })).toBeNull();
});
