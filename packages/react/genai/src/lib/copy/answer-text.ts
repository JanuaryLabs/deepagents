import type { UIMessage } from 'ai';

import { extractAnswer, markCitations } from '../chat/citations.ts';
import type { GenAIInteractiveElement } from '../elements/interactive-element.ts';

// A quoted attribute value may hold a space or '>'; the last alternative reads any other value, quoted or not.
const TAG =
  /<\/?([a-z][\w-]*)(?:\s+[^\s"'>/=]+(?:=(?:"[^\s">]*[\s>][^"]*"|'[^\s'>]*[\s>][^']*'|[^\s>]+))?)*\s*\/?>/gi;
const CODE = /(```[\s\S]*?```|`[^`\n]+`)/;

// The screen draws a declared element as its component, so the copy drops its
// tags and keeps the words a paired one wraps. Code and any other tag-like
// text keep their text as written.
function withoutElementTags(text: string, declared: Set<string>): string {
  return text
    .split(CODE)
    .map((segment, i) =>
      i % 2 === 1
        ? segment
        : segment
            .replace(TAG, (tag, name: string) =>
              declared.has(name) ? '\0' : tag,
            )
            .replace(/ \0+(?= )/g, '')
            .replaceAll('\0', ''),
    )
    .join('');
}

/**
 * The answer's text with each citation as `[n]` where it sits, then one line
 * per source, numbered as the answer draws them.
 */
export function formatAnswerAsText(
  message: UIMessage,
  elements: readonly Pick<GenAIInteractiveElement, 'name'>[],
): string {
  const { texts, sources } = extractAnswer(message);
  const declared = new Set(elements.map(({ name }) => name));
  const text = texts
    .map((answer) =>
      withoutElementTags(
        markCitations(answer, ({ source }) => `[${source.number}]`),
        declared,
      ),
    )
    .join('\n');
  if (sources.length === 0) return text;
  const list = sources.map(
    ({ number, url, title }) =>
      `[${number}] ${title !== undefined && title !== '' ? `${title} — ` : ''}${url}`,
  );
  return `${text}\n\n${list.join('\n')}`;
}
