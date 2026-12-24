import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { PersistedPromptText } from '@deepagents/react-input/browser';

import { rootWords } from '../testing/english-words.ts';

const { pastedTextLabel } = rootWords;

const skillIcon = <svg aria-hidden data-icon="host-skill" />;

describe('PersistedPromptText', () => {
  it('renders only the supported prompt markup', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { container } = render(
      <PersistedPromptText
        skillIcon={skillIcon}
        pastedTextLabel={pastedTextLabel}
        text={`Use \`sum()\` and [$report](skill://report) with [docs](https://example.com), [unsafe](javascript:alert(1)), $review, and $[data set].
\`\`\`sql
select 1
\`\`\``}
      />,
    );

    expect(screen.getByText('sum()').tagName).toBe('CODE');
    expect(screen.getByText('select 1').tagName).toBe('CODE');
    expect(
      screen.getByText('report').closest('[data-skill-id]'),
    ).toHaveAttribute('data-skill-id', 'report');
    expect(screen.getByRole('link', { name: 'docs' })).toHaveAttribute(
      'href',
      'https://example.com',
    );
    expect(screen.queryByRole('link', { name: 'unsafe' })).toBeNull();
    expect(container).toHaveTextContent('[unsafe](javascript:alert(1))');
    expect(
      screen.getByText('review').closest('[data-skill-name]'),
    ).toHaveAttribute('data-skill-name', 'review');
    expect(
      screen.getByText('data set').closest('[data-skill-name]'),
    ).toHaveAttribute('data-skill-name', 'data set');
  });

  it('ends a skill reference at the punctuation that follows it', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { container } = render(
      <PersistedPromptText
        skillIcon={skillIcon}
        pastedTextLabel={pastedTextLabel}
        text="Run $audit, then $review."
      />,
    );

    expect(
      Array.from(container.firstElementChild?.childNodes ?? [], (node) =>
        node instanceof Element
          ? `skill:${node.getAttribute('data-skill-name') ?? ''}`
          : node.textContent,
      ),
    ).toEqual(['Run ', 'skill:audit', ', then ', 'skill:review', '.']);
  });

  it('copies the canonical source for rendered references and code', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const source =
      'Use [$report](skill://report), $review, and `sum()` for this.';
    const { container } = render(
      <PersistedPromptText
        skillIcon={skillIcon}
        pastedTextLabel={pastedTextLabel}
        text={source}
      />,
    );
    const root = container.firstElementChild;
    if (!root) throw new Error('Expected prompt root');

    const range = document.createRange();
    range.selectNodeContents(root);
    const selection = window.getSelection();
    if (!selection) throw new Error('Expected document selection');
    selection.removeAllRanges();
    selection.addRange(range);

    const setData = vi.fn();
    fireEvent.copy(root, { clipboardData: { setData } });

    expect(setData).toHaveBeenCalledWith('text/plain', source);
  });

  it('draws the host icon beside each skill reference', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { container } = render(
      <PersistedPromptText
        skillIcon={skillIcon}
        pastedTextLabel={pastedTextLabel}
        text="Use [$report](skill://report) and $review now"
      />,
    );

    expect(
      Array.from(
        container.querySelectorAll('[data-persisted-source]'),
        (reference) => [
          reference.textContent,
          Array.from(reference.querySelectorAll('svg'), (icon) =>
            icon.getAttribute('data-icon'),
          ),
        ],
      ),
    ).toEqual([
      ['report', ['host-skill']],
      ['review', ['host-skill']],
    ]);
  });
});
