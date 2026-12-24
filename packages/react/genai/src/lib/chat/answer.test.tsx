import { createClock } from '@sinonjs/fake-timers';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ClockProvider } from '@zukhruf/ui';
import type { Citation, UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import {
  AgentProvider,
  CompactMessages,
  type ComponentRegistry,
  type GenAIInteractiveElement,
  NestedTrajectory,
  ReadOnlyChatTransport,
} from '@deepagents/react-genai';

class StoredMessages extends ReadOnlyChatTransport {
  uploadFile(): Promise<never> {
    return Promise.reject(new Error('This chat stores no files.'));
  }

  cancel(): Promise<void> {
    return Promise.resolve();
  }
}

function urlCitation(url: string, title: string, endIndex: number): Citation {
  return {
    source: { type: 'source', sourceType: 'url', id: url, url, title },
    startIndex: 0,
    endIndex,
  };
}

function renderAnswer(
  message: UIMessage,
  {
    registry = {},
    elements,
  }: {
    registry?: ComponentRegistry;
    elements?: GenAIInteractiveElement[];
  } = {},
) {
  render(
    <ClockProvider clock={createClock()}>
      <AgentProvider
        chatId={`answer-${message.id}`}
        registry={registry}
        transport={new StoredMessages()}
        onResetChat={() => undefined}
      >
        <CompactMessages.Root messages={[message]} elements={elements}>
          <CompactMessages.Item message={message} index={0}>
            <section data-testid="answer">
              <CompactMessages.AssistantContent />
            </section>
            <CompactMessages.Actions>
              <CompactMessages.CopyAction />
            </CompactMessages.Actions>
          </CompactMessages.Item>
        </CompactMessages.Root>
      </AgentProvider>
    </ClockProvider>,
  );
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

describe('an answer’s citations', () => {
  it('an OpenAI commentary before its tool call is not copied, and the answer’s source is Source 1 (#6384, #6133)', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const copied = stubClipboard(stack);

    // OpenAI's Responses API marks the model's preamble before a tool call
    // with phase: 'commentary'; the chat folds it into the step group.
    const answer = 'Apixaban needs no change in mild impairment.';
    renderAnswer({
      id: 'commentary',
      role: 'assistant',
      parts: [
        { type: 'step-start' },
        {
          type: 'text',
          text: 'Let me look up the label.',
          state: 'done',
          providerMetadata: { openai: { phase: 'commentary' } },
        },
        {
          type: 'tool-search',
          toolCallId: 'search-1',
          state: 'output-available',
          input: { query: 'apixaban renal' },
          output: 'found',
        },
        { type: 'step-start' },
        {
          type: 'text',
          text: answer,
          state: 'done',
          citations: [
            urlCitation('https://example.org/label', 'Label', answer.length),
          ],
        },
      ],
    });
    await userEvent.click(screen.getByRole('button', { name: 'Copy message' }));

    expect({
      pills: screen
        .getAllByRole('button', { name: /^Source / })
        .map((pill) => pill.getAttribute('aria-label')),
      copied,
    }).toEqual({
      pills: ['Source 1'],
      copied: [`${answer}[1]\n\n[1] Label — https://example.org/label`],
    });
  });

  it('a sub-agent’s text citation draws its pill, numbered from the sub-agent’s own answer (#6384)', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const sentence = 'The guide says to wait 5 hours between coats.';
    const subagentParts: UIMessage['parts'] = [
      {
        type: 'text',
        text: sentence,
        state: 'done',
        citations: [
          urlCitation('https://example.org/guide', 'Guide', sentence.length),
        ],
      },
    ];
    const registry: ComponentRegistry = {
      research: {
        static: true,
        // A host's sub-agent step replays the parts its tool output holds.
        component: () => (
          <div data-testid="subagent">
            <NestedTrajectory parts={subagentParts} />
          </div>
        ),
      },
    };
    renderAnswer(
      {
        id: 'subagent',
        role: 'assistant',
        parts: [
          {
            type: 'tool-research',
            toolCallId: 'research-1',
            state: 'output-available',
            input: { question: 'paint drying time' },
            output: { parts: subagentParts },
          },
        ],
      },
      { registry },
    );

    expect(
      within(screen.getByTestId('subagent'))
        .getAllByRole('button', { name: /^Source / })
        .map((pill) => pill.closest('p')?.textContent),
    ).toEqual([`${sentence}1`]);
  });

  it('copies its text without the tags of an element the host declares (#6090)', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const copied = stubClipboard(stack);

    renderAnswer(
      {
        id: 'a2',
        role: 'assistant',
        parts: [
          {
            type: 'text',
            text: 'The paint dries in an hour. <followup question="Next?"></followup>',
          },
        ],
      },
      {
        elements: [
          {
            name: 'followup',
            allowedAttributes: ['question'],
            component: () => null,
          },
        ],
      },
    );
    await userEvent.click(screen.getByRole('button', { name: 'Copy message' }));

    expect(copied.map((text) => text.trimEnd())).toEqual([
      'The paint dries in an hour.',
    ]);
  });
});
