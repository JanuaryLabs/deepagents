import { createClock } from '@sinonjs/fake-timers';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ClockProvider } from '@zukhruf/ui';
import type { ChatStatus, Citation, ToolUIPart, UIMessage } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  AgentProvider,
  CompactMessages,
  type ComponentRegistry,
  type GenAIInteractiveElement,
  type ImageUrlCheck,
  ReadOnlyChatTransport,
  extractAnswer,
} from '@deepagents/react-genai';

class StoredMessages extends ReadOnlyChatTransport {
  uploadFile(): Promise<never> {
    return Promise.reject(new Error('This chat stores no files.'));
  }

  cancel(): Promise<void> {
    return Promise.resolve();
  }
}

// A host that labels its steps with sentences, as Meddit does.
const searchInput = z.object({ question: z.string() });

const registry: ComponentRegistry = {
  search: {
    static: true,
    component: () => null,
    label: (part) => ({
      kind: 'sentence',
      text: `Searched: ${searchInput.parse(part.input).question}`,
    }),
  },
  read: {
    static: true,
    component: () => null,
    label: () => ({ kind: 'sentence', text: 'Read the label section' }),
  },
  research: {
    static: true,
    component: () => <div data-testid="subagent">Research agent</div>,
  },
};

// A host element and image check, as Meddit declares them on the chat.
const elements: GenAIInteractiveElement[] = [
  {
    name: 'no-source',
    allowedAttributes: ['passage'],
    component: ({ passage }) => (
      <mark>{`No source for ${String(passage)}`}</mark>
    ),
  },
];
const imageUrlCheck: ImageUrlCheck = () => Promise.resolve('safe');

const question: UIMessage = {
  id: 'question',
  role: 'user',
  parts: [{ type: 'text', text: 'How should oxycodone be dosed at 85?' }],
};

function Chat({ answer, status }: { answer: UIMessage; status: ChatStatus }) {
  const messages = [question, answer];
  return (
    <ClockProvider clock={createClock()}>
      <AgentProvider
        chatId="narration-fold"
        registry={registry}
        transport={new StoredMessages()}
        onResetChat={() => undefined}
      >
        <CompactMessages.Root
          messages={messages}
          status={status}
          elements={elements}
          imageUrlCheck={imageUrlCheck}
        >
          <CompactMessages.Item message={answer} index={1}>
            <section data-testid="answer">
              <CompactMessages.AssistantContent />
            </section>
            <CompactMessages.Actions>
              <CompactMessages.CopyAction />
            </CompactMessages.Actions>
            {/* What a host's own note reads, as a div: an output is a status. */}
            <div data-testid="host-text">
              {extractAnswer(answer)
                .texts.map(({ text }) => text)
                .join('\n')}
            </div>
          </CompactMessages.Item>
          <CompactMessages.Thinking />
        </CompactMessages.Root>
      </AgentProvider>
    </ClockProvider>
  );
}

function renderAnswer(parts: UIMessage['parts'], status: ChatStatus = 'ready') {
  const answer: UIMessage = { id: 'answer', role: 'assistant', parts };
  const view = render(<Chat answer={answer} status={status} />);
  return {
    rerender: (next: UIMessage['parts'], nextStatus: ChatStatus = status) =>
      view.rerender(
        <Chat
          answer={{ id: 'answer', role: 'assistant', parts: next }}
          status={nextStatus}
        />,
      ),
  };
}

/** The step-group lines of the answer: its closed disclosure triggers. */
function groupLines() {
  return within(screen.getByTestId('answer'))
    .queryAllByRole('button', { expanded: false })
    .map((trigger) => trigger.textContent);
}

function answerText() {
  return screen.getByTestId('answer').textContent;
}

function stubClipboard(stack: DisposableStack) {
  const copied: string[] = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: (text: string) => {
        copied.push(text);
        return Promise.resolve();
      },
    },
  });
  stack.defer(() => void Reflect.deleteProperty(navigator, 'clipboard'));
  return copied;
}

let call = 0;

function search(
  query: string,
  state: 'output-available' | 'input-available' = 'output-available',
  toolCallId = `search-${++call}`,
): ToolUIPart {
  const input = { question: query };
  return state === 'output-available'
    ? { type: 'tool-search', toolCallId, state, input, output: 'found' }
    : { type: 'tool-search', toolCallId, state, input };
}

function text(
  value: string,
  extra: Partial<Extract<UIMessage['parts'][number], { type: 'text' }>> = {},
): UIMessage['parts'][number] {
  return { type: 'text', text: value, state: 'done', ...extra };
}

const reasoning: UIMessage['parts'][number] = {
  type: 'reasoning',
  text: 'Thinking about the label.',
  state: 'done',
};

function urlCitation(url: string, endIndex: number): Citation {
  return {
    source: { type: 'source', sourceType: 'url', id: url, url, title: url },
    startIndex: 0,
    endIndex,
  };
}

// The narrations of a recorded Meddit answer (DeepSeek, b-q14), trimmed.
const narrations = [
  "I'll search the evidence for guidance on oxycodone dosing in older opioid-naive patients.",
  'The first search mostly returned fentanyl and morphine labels. Let me search again specifically for oxycodone immediate-release label dosing and geriatric guidance.',
  'Now let me find the immediate-release oxycodone label specifically, since acute pain calls for IR dosing.',
  "The search is giving me what I need. Let me check the immediate-release label's full dosage section for any explicit elderly/debilitated starting-dose instruction.",
];
const finalAnswer =
  'Use immediate-release oxycodone, start at about 2.5 mg, and titrate slowly.';

function recordedAnswer(): UIMessage['parts'] {
  return [
    { type: 'step-start' },
    text(narrations[0]),
    search('oxycodone in opioid-naive elderly'),
    { type: 'step-start' },
    reasoning,
    text(narrations[1]),
    search('oxycodone IR initial dose'),
    search('oxycodone geriatric use'),
    { type: 'step-start' },
    reasoning,
    text(narrations[2]),
    search('oxycodone IR label'),
    { type: 'step-start' },
    reasoning,
    text(narrations[3]),
    search('oxycodone IR dosage section'),
    { type: 'step-start' },
    reasoning,
    text('## Short answer\n\n'),
    text(finalAnswer),
  ];
}

describe('a narration folds into its step group (#6133)', () => {
  it('a settled answer with four narrations draws one group, and opening it shows each narration before its own steps', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    renderAnswer(recordedAnswer());

    const before = { lines: groupLines().length, answer: answerText() };
    const trigger = within(screen.getByTestId('answer')).getAllByRole(
      'button',
    )[0];
    await userEvent.click(trigger);
    // What the opened group shows below its line, then the answer.
    const opened = answerText().slice(trigger.textContent.length);
    const order = [
      narrations[0],
      'Searched: oxycodone in opioid-naive elderly',
      narrations[1],
      'Searched: oxycodone IR initial dose',
      narrations[2],
      'Searched: oxycodone IR label',
      narrations[3],
      'Searched: oxycodone IR dosage section',
      finalAnswer,
    ].map((line) => opened.indexOf(line));

    expect({
      lines: before.lines,
      narrationsShown: narrations.filter((line) =>
        before.answer.includes(line),
      ),
      order: order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])),
    }).toEqual({ lines: 1, narrationsShown: [], order: true });
  });

  it('the last step’s text stays answer text (an Anthropic text before its tool_use)', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    renderAnswer([
      { type: 'step-start' },
      text('Let me check the label.'),
      search('apixaban renal dosing'),
      { type: 'step-start' },
      text('No change is needed in mild renal impairment.'),
    ]);

    expect({
      lines: groupLines().length,
      answer: answerText().includes(
        'No change is needed in mild renal impairment.',
      ),
      narration: answerText().includes('Let me check the label.'),
    }).toEqual({ lines: 1, answer: true, narration: false });
  });

  it('a text that cites a source stays answer text with its pill, though a tool call follows it', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const cited = 'The label gives 5 mg every 4 to 6 hours.';
    renderAnswer([
      { type: 'step-start' },
      text(cited, {
        citations: [urlCitation('https://example.org/label', cited.length)],
      }),
      search('oxycodone geriatric use'),
      { type: 'step-start' },
      text(finalAnswer),
    ]);

    expect({
      cited: answerText().includes(cited),
      pills: screen
        .getAllByRole('button', { name: /^Source / })
        .map((pill) => pill.getAttribute('aria-label')),
    }).toEqual({ cited: true, pills: ['Source 1'] });
  });

  it('a text that ends its step stays answer text, though the next step calls a tool', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const closing = 'The first label gives 5 mg every 4 to 6 hours.';
    renderAnswer([
      { type: 'step-start' },
      text(closing),
      { type: 'step-start' },
      search('oxycodone geriatric use'),
      { type: 'step-start' },
      text(finalAnswer),
    ]);

    expect({
      closing: answerText().includes(closing),
      host: screen.getByTestId('host-text').textContent?.includes(closing),
    }).toEqual({ closing: true, host: true });
  });

  it('a text followed by a source-url and then a tool call stays answer text', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const sourced = 'The label sets the starting range.';
    renderAnswer([
      { type: 'step-start' },
      text(sourced),
      {
        type: 'source-url',
        sourceId: 'label',
        url: 'https://example.org/label',
        title: 'Label',
      },
      search('oxycodone geriatric use'),
      { type: 'step-start' },
      text(finalAnswer),
    ]);

    expect({
      sourced: answerText().includes(sourced),
      host: screen.getByTestId('host-text').textContent?.includes(sourced),
    }).toEqual({ sourced: true, host: true });
  });

  it('OpenAI commentary draws inside the one opened group', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const commentary = {
      providerMetadata: { openai: { phase: 'commentary' } },
    };
    renderAnswer([
      { type: 'step-start' },
      reasoning,
      text(
        "I'll look this up in the drug label and the literature.",
        commentary,
      ),
      search('rivaroxaban missed dose'),
      { type: 'step-start' },
      reasoning,
      text('Let me read the Xarelto section on missed doses.', commentary),
      {
        type: 'tool-read',
        toolCallId: 'read-1',
        state: 'output-available',
        input: { id: 'dailymed:xarelto:2.5' },
        output: 'section',
      },
      { type: 'step-start' },
      text('Take the missed dose the same day.'),
    ]);

    const lines = groupLines().length;
    await userEvent.click(
      within(screen.getByTestId('answer')).getAllByRole('button')[0],
    );

    expect({
      lines,
      first: answerText().includes(
        "I'll look this up in the drug label and the literature.",
      ),
      second: answerText().includes(
        'Let me read the Xarelto section on missed doses.',
      ),
    }).toEqual({ lines: 1, first: true, second: true });
  });

  it('while the steps run, the group line is the latest narration; once the answer comes, the line is the settled title and the group closes', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const first = search('oxycodone in opioid-naive elderly');
    const view = renderAnswer(
      [
        { type: 'step-start' },
        text(narrations[0]),
        first,
        { type: 'step-start' },
        text(narrations[1]),
        search('oxycodone IR initial dose', 'input-available', 'search-live'),
      ],
      'streaming',
    );
    const live = within(screen.getByTestId('answer')).getAllByRole('button')[0]
      .textContent;

    view.rerender(
      [
        { type: 'step-start' },
        text(narrations[0]),
        first,
        { type: 'step-start' },
        text(narrations[1]),
        search('oxycodone IR initial dose', 'output-available', 'search-live'),
        { type: 'step-start' },
        text(finalAnswer),
      ],
      'ready',
    );

    expect({ live, settled: groupLines() }).toEqual({
      live: narrations[1],
      settled: ['Searched: oxycodone IR initial dose+1'],
    });
  });

  it('a running text with no tool call yet is answer text, and moves into the group line when its tool call starts', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const first = search('oxycodone in opioid-naive elderly');
    const tail = text(narrations[1], { state: 'streaming' });
    const view = renderAnswer(
      [
        { type: 'step-start' },
        text(narrations[0]),
        first,
        { type: 'step-start' },
        tail,
      ],
      'streaming',
    );
    const held = screen.getByTestId('host-text').textContent;

    view.rerender([
      { type: 'step-start' },
      text(narrations[0]),
      first,
      { type: 'step-start' },
      text(narrations[1]),
      search('oxycodone IR initial dose', 'input-available'),
    ]);

    expect({
      held: held?.includes(narrations[1]),
      line: within(screen.getByTestId('answer')).getAllByRole('button')[0]
        .textContent,
      host: screen.getByTestId('host-text').textContent,
    }).toEqual({ held: true, line: narrations[1], host: '' });
  });

  it('a running OpenAI commentary with no tool call and no group is the thinking line, not answer text', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const note = 'Let me search the DailyMed labels for apixaban.';
    renderAnswer(
      [
        { type: 'step-start' },
        reasoning,
        text(note, {
          state: 'streaming',
          providerMetadata: { openai: { phase: 'commentary' } },
        }),
      ],
      'streaming',
    );

    expect({
      status: screen.getByRole('status').textContent,
      answer: answerText().includes(note),
    }).toEqual({ status: note, answer: false });
  });

  it('a folded narration draws the host’s element and a checked image inside the opened group', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const chart = 'https://example.org/dose-chart.png';
    renderAnswer([
      { type: 'step-start' },
      text(
        `Let me check the label again. <no-source passage="SCADMI" /> ![dose chart](${chart})`,
      ),
      search('oxycodone IR label'),
      { type: 'step-start' },
      text(finalAnswer),
    ]);
    await userEvent.click(
      within(screen.getByTestId('answer')).getAllByRole('button')[0],
    );

    await vi.waitFor(() =>
      expect({
        element: screen.getByText('No source for SCADMI').tagName,
        image: document.querySelector('img')?.getAttribute('src'),
      }).toEqual({ element: 'MARK', image: chart }),
    );
  });

  it('Copy leaves every narration out and starts with the answer', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const copied = stubClipboard(stack);

    renderAnswer(recordedAnswer());
    await userEvent.click(screen.getByRole('button', { name: 'Copy message' }));

    expect({
      starts: copied.at(-1)?.startsWith('## Short answer'),
      narrations: narrations.filter((line) => copied.at(-1)?.includes(line)),
    }).toEqual({ starts: true, narrations: [] });
  });

  it('a narration before a sub-agent call alone stands as its own line, outside any group, and is not copied', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const copied = stubClipboard(stack);

    const note = 'I will ask the research agent to compare the labels.';
    renderAnswer([
      { type: 'step-start' },
      text(note),
      {
        type: 'tool-research',
        toolCallId: 'research-1',
        state: 'output-available',
        input: { task: 'compare labels' },
        output: 'done',
        toolMetadata: { kind: 'subagent', displayName: 'Research' },
      },
      { type: 'step-start' },
      text(finalAnswer),
    ]);
    const shown = answerText().includes(note);
    await userEvent.click(screen.getByRole('button', { name: 'Copy message' }));

    expect({ shown, lines: groupLines(), copied }).toEqual({
      shown: true,
      lines: [],
      copied: [finalAnswer],
    });
  });
});
