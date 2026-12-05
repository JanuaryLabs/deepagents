import type { UIMessage } from 'ai';

import { attachedUploads } from './attached-uploads.ts';

/** The composer's attachment marker; N counts the message's uploads from 1, all kinds in one sequence. */
const ATTACHMENT_MARKER = /\[(?:Image|Video|Audio) #(\d+)\]/g;

const PREVIEW_GRAPHEMES = 60;

/**
 * A session's first user message as one line: its text without the markers
 * of its attached uploads, whitespace collapsed, or the uploads' names when
 * that leaves no text. `undefined` when it has neither.
 */
export function sessionText(message: UIMessage): string | undefined {
  const uploads = attachedUploads(message);
  const text = message.parts
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n')
    .replace(ATTACHMENT_MARKER, (marker, n: string) =>
      Number(n) >= 1 && Number(n) <= uploads.length ? ' ' : marker,
    )
    .replace(/\s+/g, ' ')
    .trim();
  const line = text || uploads.map(({ name }) => name).join(', ');
  if (!line) return undefined;
  return line;
}

/** The one-line preview of a session's first user message: its `sessionText`, cut at 60 graphemes then '…'. */
export function sessionPreview(message: UIMessage): string | undefined {
  const line = sessionText(message);
  if (line === undefined) return undefined;
  const graphemes = Array.from(
    new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(line),
    ({ segment }) => segment,
  );
  return graphemes.length > PREVIEW_GRAPHEMES
    ? `${graphemes.slice(0, PREVIEW_GRAPHEMES).join('')}…`
    : line;
}
