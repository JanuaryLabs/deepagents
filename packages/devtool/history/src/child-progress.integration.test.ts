import { JSDOM } from 'jsdom';
import assert from 'node:assert/strict';
import { EventEmitter, on } from 'node:events';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

import type { AgentHistoryItem } from '@deepagents/agent';
import {
  ChildProgressList,
  type RuntimeEvent,
  RuntimeEventsProvider,
} from '@deepagents/devtool-history';
import type { ChildProgress } from '@deepagents/sessions';

test('DevTool projects owner events into bounded child rows for the selected project and resyncs on ready', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>');
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  const owner = new EventEmitter<{ event: [RuntimeEvent] }>();
  const reads: AbortSignal[] = [];
  async function* events({ signal }: { signal: AbortSignal }) {
    reads.push(signal);
    try {
      for await (const [event] of on(owner, 'event', { signal })) {
        yield event;
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
  const send = async (event: RuntimeEvent) =>
    act(async () => {
      owner.emit('event', event);
      await setImmediate();
    });
  Object.defineProperties(globalThis, {
    window: { value: dom.window, configurable: true },
    document: { value: dom.window.document, configurable: true },
    IS_REACT_ACT_ENVIRONMENT: { value: true, configurable: true },
  });
  const container = dom.window.document.getElementById('root');
  assert.ok(container);
  const root = createRoot(container);
  const child: ChildProgress = {
    chatId: 'child-one',
    treeId: 'project-one',
    parentChatId: 'project-one',
    path: '/root/research',
    declarationName: 'researcher',
    state: 'queued',
    activities: {
      spawn: {
        id: 'spawn-one',
        type: 'spawn',
        at: 1,
        actorPath: '/root',
        targetPath: '/root/research',
        streamId: 'turn-one',
      },
    },
  };
  const other: ChildProgress = {
    ...child,
    chatId: 'child-two',
    treeId: 'project-two',
    parentChatId: 'project-two',
    path: '/root/other',
    activities: {},
  };
  const history: AgentHistoryItem[] = [child, other].map((entry) => ({
    chatId: entry.treeId,
    userId: 'owner',
    createdAt: 1,
    updatedAt: 1,
    messageCount: 1,
    status: { type: 'idle' },
    children: [entry],
  }));
  const render = async (treeId: string) =>
    act(() =>
      root.render(
        createElement(RuntimeEventsProvider, {
          events,
          history,
          onEvent: () => {},
          children: createElement(ChildProgressList, { treeId }),
        }),
      ),
    );
  const emit = async (progress: ChildProgress) =>
    send({
      type: 'change',
      resource: 'conversation',
      id: progress.chatId,
      status: { type: 'idle' },
      child: progress,
    });
  try {
    await render('project-one');
    assert.equal(reads.length, 1);
    assert.match(container.textContent ?? '', /research/);
    assert.match(container.textContent ?? '', /Queued/);
    assert.doesNotMatch(container.textContent ?? '', /other/);
    await emit({ ...other, state: 'failed' });
    assert.doesNotMatch(container.textContent ?? '', /Failed|other/);
    for (const [index, kind] of (
      ['message', 'followup', 'interrupt', 'completion'] as const
    ).entries()) {
      await emit({
        ...child,
        state: kind === 'interrupt' ? 'interrupted' : 'completed',
        activities: {
          ...child.activities,
          [kind]: {
            id: kind,
            type: kind,
            at: index + 2,
            actorPath: '/root',
            targetPath: child.path,
            streamId: 'turn-two',
          },
        },
      });
      assert.equal(container.querySelectorAll('li').length, 1);
      assert.match(
        container.textContent ?? '',
        new RegExp(
          {
            message: 'Message sent',
            followup: 'Follow-up sent',
            interrupt: 'Interrupt accepted',
            completion: 'Turn finished',
          }[kind],
        ),
      );
    }
    await emit({ ...child, state: 'waitingOnApproval' });
    assert.match(container.textContent ?? '', /Waiting on approval/);
    await emit({ ...child, state: 'waitingOnUserInput' });
    assert.match(container.textContent ?? '', /Waiting on user input/);
    history[0] = {
      ...history[0],
      children: [{ ...child, state: 'completed', activities: {} }],
    };
    await send({ type: 'ready' });
    await render('project-one');
    assert.match(container.textContent ?? '', /Completed/);
    assert.doesNotMatch(container.textContent ?? '', /Waiting on/);
    await render('project-two');
    assert.match(container.textContent ?? '', /other/);
    assert.doesNotMatch(container.textContent ?? '', /research/);
    await render('empty-project');
    assert.equal(container.textContent, '');
  } finally {
    await act(() => root.unmount());
    assert.deepStrictEqual(
      reads.map((signal) => signal.aborted),
      [true],
    );
    dom.window.close();
    for (const key of ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT']) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
