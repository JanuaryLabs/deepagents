import { cleanup, render, screen } from '@testing-library/react';
import type { Citation, UIMessage } from 'ai';
import type { ReactNode } from 'react';
import { expect, test } from 'vitest';

import {
  AgentProvider,
  CompactMessages as Messages,
  ReadOnlyChatTransport,
  Response,
} from '@deepagents/react-genai';

class StoredMessages extends ReadOnlyChatTransport {
  uploadFile(): Promise<never> {
    return Promise.reject(new Error('This chat stores no files.'));
  }

  cancel(): Promise<void> {
    return Promise.resolve();
  }
}

// Each paragraph as a model writes it, and whether its only child is bold.
// Only the parsed shape counts: a bold label followed by plain words, a colon
// outside the bold, two bold runs or italics are not bold-only lines.
const paragraphs = [
  ['**Dose adjustments**', 'Dose adjustments', true],
  ['**Dose:**', 'Dose:', true],
  [
    '**Apixaban** (Eliquis) needs no change in mild impairment.',
    'Apixaban (Eliquis) needs no change in mild impairment.',
    false,
  ],
  ['**Dose**:', 'Dose:', false],
  ['**Renal** and **hepatic**', 'Renal and hepatic', false],
  ['**Renal** **hepatic**', 'Renal hepatic', false],
  ['*Dose adjustments*', 'Dose adjustments', false],
  ['Reduce to 2.5 mg twice daily.', 'Reduce to 2.5 mg twice daily.', false],
] as const;

test.each([
  ['static', 'static'],
  ['streaming', undefined],
] as const)(
  'in %s mode only a paragraph whose one child is bold carries data-strong-only',
  (_case, mode) => {
    try {
      const { container } = render(
        <Response mode={mode}>
          {paragraphs.map(([markdown]) => markdown).join('\n\n')}
        </Response>,
      );

      expect(
        [...container.querySelectorAll('p')].map((paragraph) => [
          paragraph.textContent,
          paragraph.hasAttribute('data-strong-only'),
        ]),
      ).toEqual(paragraphs.map(([, text, strongOnly]) => [text, strongOnly]));
    } finally {
      cleanup();
    }
  },
);

function AgentHarness({ children }: { children: ReactNode }) {
  return (
    <AgentProvider
      chatId="strong-only-test"
      debugMode={false}
      registry={{}}
      transport={new StoredMessages()}
      onResetChat={() => undefined}
    >
      {children}
    </AgentProvider>
  );
}

function urlCitation(url: string, endIndex: number): Citation {
  return {
    source: { type: 'source', sourceType: 'url', id: url, url, title: url },
    startIndex: 0,
    endIndex,
  };
}

test('in a cited answer only the bold-only lead line carries data-strong-only, not the cited paragraphs', () => {
  try {
    const lead = '**Dose adjustments**';
    const dose = 'Reduce to 2.5 mg twice daily in adults over 80.';
    const brand = '**Apixaban** (Eliquis) is not advised in severe impairment.';
    const text = [lead, dose, brand].join('\n\n');
    const answer: UIMessage = {
      id: 'asst-1',
      role: 'assistant',
      parts: [
        {
          type: 'text',
          text,
          citations: [
            urlCitation(
              'https://pubmed.example/1',
              lead.length + 2 + dose.length - 1,
            ),
            urlCitation('https://pubmed.example/2', text.length - 1),
          ],
        },
      ],
    };

    const { container } = render(
      <Messages.Root messages={[answer]}>
        <Messages.Item message={answer} index={0}>
          <Messages.AssistantContent />
        </Messages.Item>
      </Messages.Root>,
      { wrapper: AgentHarness },
    );

    expect({
      paragraphs: container.querySelectorAll('p').length,
      strongOnly: [...container.querySelectorAll('p[data-strong-only]')].map(
        (paragraph) => paragraph.textContent,
      ),
      citedStrongOnly: screen
        .getAllByRole('button', { name: /^Source / })
        .map((pill) => pill.closest('p')?.hasAttribute('data-strong-only')),
    }).toEqual({
      paragraphs: 3,
      strongOnly: ['Dose adjustments'],
      citedStrongOnly: [false, false],
    });
  } finally {
    cleanup();
  }
});
