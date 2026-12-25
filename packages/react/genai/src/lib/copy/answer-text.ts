import type { UIMessage } from 'ai';

import { extractAnswer, markCitations } from '../chat/citations.ts';
import type { GenAIInteractiveElement } from '../elements/interactive-element.ts';

// A quoted attribute value may hold a space or '>'; the last alternative reads any other value, quoted or not.
const TAG =
  /<\/?([a-z][\w-]*)(?:\s+[^\s"'>/=]+(?:=(?:"[^\s">]*[\s>][^"]*"|'[^\s'>]*[\s>][^']*'|[^\s>]+))?)*\s*\/?>/gi;
const CODE = /(```[\s\S]*?```|`[^`\n]+`)/;

// A gap is the '\0' of each dropped tag with the spaces around it. It closes
// to one space, or to none where a sentence has none: at a line's edge (two
// spaces there are a Markdown line break), inside an opening or closing
// bracket or emphasis run, and before punctuation or a citation's [n].
const GAP_AT_OPENING =
  /(?<=^[ \t]*|(?:^|[\s\p{Ps}\p{Pi}])[*_~]+|[\p{Ps}\p{Pi}])\0[ \t\0]*/gmu;
const GAP_AT_LINE_END = /[ \t]*\0(?:[ \t]*\0)*(?: $|(?= {2,}$|$))/gm;
// Punctuation that opens a word (.env, .5 mg, ./run) and a link whose text is a number keep the space.
// A straight quote keeps it too: it may open or close.
const GAP_AT_CLOSING =
  /[ \t]*\0(?:[ \t]*\0)*(?=[*_~]*(?:(?![.…:!?%]+[\p{L}\p{N}]|\.+\/)[\p{Terminal_Punctuation}\p{Pe}\p{Pf}…%٪]|\[\d+\](?!\())|[*_~]+(?:\s|$))/gu;
const GAP = /[ \t]*\0[ \t\0]*/g;

// The screen draws a declared element as its component, so the copy drops its
// tags and keeps the words a paired one wraps. Code and any other tag-like
// text keep their text as written.
function withoutElementTags(text: string, declared: Set<string>): string {
  return text
    .split(CODE)
    .map((segment, i) =>
      i % 2 === 1
        ? segment
        : segment.replace(TAG, (tag, name: string) =>
            declared.has(name) ? '\0' : tag,
          ),
    )
    .join('')
    .replace(GAP_AT_OPENING, '')
    .replace(GAP_AT_LINE_END, '')
    .replace(GAP_AT_CLOSING, '')
    .replace(GAP, (gap) => (/[ \t]/.test(gap) ? ' ' : ''));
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
