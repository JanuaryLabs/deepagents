import { createClock } from '@sinonjs/fake-timers';
import { cleanup, render, screen } from '@testing-library/react';
import { ClockProvider } from '@zukhruf/ui';
import type { Citation, UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import {
  AgentProvider,
  CompactMessages,
  type GenAIInteractiveElement,
} from '@deepagents/react-genai';

import { clipboardWritesOnClick } from '../../testing/clipboard-writes-on-click.ts';
import { StoredMessagesTransport } from '../../testing/stored-messages-transport.ts';

// Meddit's link back to a reader's annotation (#6518): its words come from the component, not from the answer's text.
const annotationCite: GenAIInteractiveElement = {
  name: 'annotation-cite',
  allowedAttributes: ['annotation'],
  component: ({ annotation }) => (
    <sup>{`Annotation ${String(annotation)}`}</sup>
  ),
};

// A paired element: the answer's text holds the words it draws.
const passageCite: GenAIInteractiveElement = {
  name: 'passage-cite',
  allowedAttributes: ['passage'],
  component: ({ children }) => <span data-testid="passage">{children}</span>,
};

function renderAnswer(
  text: string,
  {
    citations,
    streaming = false,
  }: {
    citations?: Citation[];
    streaming?: boolean;
  } = {},
) {
  const message: UIMessage = {
    id: 'answer',
    role: 'assistant',
    parts: [
      {
        type: 'text',
        text,
        citations,
        state: streaming ? 'streaming' : 'done',
      },
    ],
  };
  render(
    <ClockProvider clock={createClock()}>
      <AgentProvider
        chatId="answer-text-test"
        transport={new StoredMessagesTransport()}
        onResetChat={() => undefined}
      >
        <CompactMessages.Root
          messages={[message]}
          elements={[annotationCite, passageCite]}
          status={streaming ? 'streaming' : 'ready'}
        >
          <CompactMessages.Item message={message} index={0}>
            <CompactMessages.AssistantContent />
            <CompactMessages.CopyAction />
          </CompactMessages.Item>
        </CompactMessages.Root>
      </AgentProvider>
    </ClockProvider>,
  );
}

function annotationsOnScreen() {
  return screen.getAllByText(/^Annotation \d$/).map((link) => link.textContent);
}

// The Arabic answer of #6552: one link ends a paragraph and the next one starts the paragraph after it.
const arabicAnswer = [
  'يُعدّ **الميتفورمين** علاج *الخط الأول* <annotation-cite annotation="1" />',
  '<annotation-cite annotation="2" /> ولم تُظهر [الدراسة](https://pubmed.example/1) فرقًا عند `eGFR` أقل من 30 <annotation-cite annotation="3" />، ولا يُنصح به.',
].join('\n\n');
const arabicCopy = [
  'يُعدّ **الميتفورمين** علاج *الخط الأول*',
  'ولم تُظهر [الدراسة](https://pubmed.example/1) فرقًا عند `eGFR` أقل من 30، ولا يُنصح به.',
].join('\n\n');

const markedUpAnswer = [
  '**Avoid apixaban <annotation-cite annotation="1" />** in *<annotation-cite annotation="2" /> severe* impairment.',
  '[The label <annotation-cite annotation="3" />](https://label.example/1) <annotation-cite annotation="4" />**agrees**, and so does <annotation-cite annotation="5" />`eGFR`.',
  '**Dose.**<annotation-cite annotation="6" /> Take 5 mg.',
].join('\n\n');
const markedUpCopy = [
  '**Avoid apixaban** in *severe* impairment.',
  '[The label](https://label.example/1) **agrees**, and so does `eGFR`.',
  '**Dose.** Take 5 mg.',
].join('\n\n');

describe('Copy of an answer with inline elements (#6552)', () => {
  it('copies the Arabic answer with every word and no stray space where a link was', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    renderAnswer(arabicAnswer);

    expect({
      screen: annotationsOnScreen(),
      copied: await clipboardWritesOnClick('Copy message'),
    }).toEqual({
      screen: ['Annotation 1', 'Annotation 2', 'Annotation 3'],
      copied: [arabicCopy],
    });
  });

  it('copies the Arabic answer the same while it still streams', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    renderAnswer(arabicAnswer, { streaming: true });

    expect({
      screen: annotationsOnScreen(),
      copied: await clipboardWritesOnClick('Copy message'),
    }).toEqual({
      screen: ['Annotation 1', 'Annotation 2', 'Annotation 3'],
      copied: [arabicCopy],
    });
  });

  it('leaves no space before the punctuation, the citation or the paragraph end after a link', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    // A real Meddit sentence, with its marker before the period.
    const first =
      'Use **Cockcroft-Gault CrCl, not eGFR** — underdosing was associated with worse outcomes <annotation-cite annotation="1" />';
    const text = `${first}. A higher dose *does not* increase effectiveness (see <annotation-cite annotation="2" />) <annotation-cite annotation="3" /> <annotation-cite annotation="4" />. `;

    renderAnswer(text, {
      citations: [
        {
          source: {
            type: 'source',
            sourceType: 'url',
            id: 'label',
            url: 'https://label.example/apixaban',
          },
          startIndex: 0,
          endIndex: first.length,
        },
      ],
    });

    expect(await clipboardWritesOnClick('Copy message')).toEqual([
      [
        'Use **Cockcroft-Gault CrCl, not eGFR** — underdosing was associated with worse outcomes[1]. A higher dose *does not* increase effectiveness (see). ',
        '',
        '[1] https://label.example/apixaban',
      ].join('\n'),
    ]);
  });

  it('keeps bold, italic and link markup whole when a link to an annotation sits at its edge', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    renderAnswer(markedUpAnswer);

    expect(await clipboardWritesOnClick('Copy message')).toEqual([
      markedUpCopy,
    ]);
  });

  it('keeps the same markup whole while the answer still streams', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    renderAnswer(markedUpAnswer, { streaming: true });

    expect({
      screen: annotationsOnScreen(),
      copied: await clipboardWritesOnClick('Copy message'),
    }).toEqual({
      screen: [
        'Annotation 1',
        'Annotation 2',
        'Annotation 3',
        'Annotation 4',
        'Annotation 5',
        'Annotation 6',
      ],
      copied: [markedUpCopy],
    });
  });

  it('keeps the space before a paired element whose words open with punctuation', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    renderAnswer(
      [
        'use <passage-cite passage="p1">.env</passage-cite> file',
        'dose <passage-cite passage="p2">.5 mg</passage-cite> daily, never <passage-cite passage="p3">**.25 mg**</passage-cite> twice',
        'run <passage-cite passage="p4">./dose.sh</passage-cite> first',
      ].join('\n\n'),
    );

    expect(await clipboardWritesOnClick('Copy message')).toEqual([
      [
        'use .env file',
        'dose .5 mg daily, never **.25 mg** twice',
        'run ./dose.sh first',
      ].join('\n\n'),
    ]);
  });

  it('keeps the space before a link whose text is a number', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    renderAnswer(
      'The trial <annotation-cite annotation="1" />[2024](https://pubmed.example/2) agrees.',
    );

    expect(await clipboardWritesOnClick('Copy message')).toEqual([
      'The trial [2024](https://pubmed.example/2) agrees.',
    ]);
  });

  it('leaves no space before an ellipsis or a percent sign after a link', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    renderAnswer(
      [
        'It may take longer <annotation-cite annotation="1" />… and fails in 5 <annotation-cite annotation="2" />% of cases.',
        'يفشل في ٥ <annotation-cite annotation="3" />٪ من الحالات.',
      ].join('\n\n'),
    );

    expect(await clipboardWritesOnClick('Copy message')).toEqual([
      [
        'It may take longer… and fails in 5% of cases.',
        'يفشل في ٥٪ من الحالات.',
      ].join('\n\n'),
    ]);
  });

  it('leaves no space before an Arabic question mark or semicolon after a link', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    renderAnswer(
      'هل الجرعة آمنة <annotation-cite annotation="1" />؟ نعم <annotation-cite annotation="2" />؛ راجع الطبيب.',
    );

    expect(await clipboardWritesOnClick('Copy message')).toEqual([
      'هل الجرعة آمنة؟ نعم؛ راجع الطبيب.',
    ]);
  });

  it('keeps the words that paired elements wrap, with one space between them', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    renderAnswer(
      'راجع <passage-cite passage="p1">نشرة الدواء</passage-cite> <passage-cite passage="p2">**والدليل**</passage-cite> أولًا، ثم <passage-cite passage="p3"> الجرعة </passage-cite>.',
    );

    expect(await clipboardWritesOnClick('Copy message')).toEqual([
      'راجع نشرة الدواء **والدليل** أولًا، ثم الجرعة.',
    ]);
  });

  it('keeps the line break and the list indentation beside a link', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    renderAnswer(
      [
        'Take it twice daily <annotation-cite annotation="1" />  ',
        'with food.',
        '',
        '- Avoid in severe impairment',
        '  - <annotation-cite annotation="2" /> Child-Pugh C',
        '',
        '  <annotation-cite annotation="3" /> Reduce the dose.',
      ].join('\n'),
    );

    expect(await clipboardWritesOnClick('Copy message')).toEqual([
      [
        'Take it twice daily  ',
        'with food.',
        '',
        '- Avoid in severe impairment',
        '  - Child-Pugh C',
        '',
        '  Reduce the dose.',
      ].join('\n'),
    ]);
  });
});
