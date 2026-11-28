import type { SourceUrlUIPart, TextUIPart, UIMessage } from 'ai';
import { isStaticToolUIPart, isTextUIPart } from 'ai';

import { citationsInReadingOrder } from '../citation-order.ts';
import type { AnswerSource, AnswerText, UrlCitation } from '../citations.ts';

export type TimelineNodeKind = 'tool' | 'dynamic-tool' | 'reasoning';

type TextPartAt = { part: TextUIPart; idx: number };
type PartAt = { part: UIMessage['parts'][number]; idx: number };

export type MessageTrajectorySegment =
  | { kind: 'text'; parts: TextPartAt[]; answer: AnswerText }
  | { kind: 'commentary'; parts: TextPartAt[] }
  | ({ kind: 'file' } & PartAt)
  | ({ kind: 'tool' } & PartAt)
  | ({ kind: 'dynamic-tool' } & PartAt)
  | ({ kind: 'reasoning' } & PartAt)
  | {
      kind: 'source';
      parts: { part: SourceUrlUIPart; idx: number; source: AnswerSource }[];
    };

type GroupedSegment =
  | Exclude<MessageTrajectorySegment, { kind: 'text' | 'source' }>
  | { kind: 'text'; parts: TextPartAt[] }
  | { kind: 'source'; parts: { part: SourceUrlUIPart; idx: number }[] };

/** OpenAI's progress notes, which the chat shows only as its thinking line. */
export function isCommentaryTextPart(part: UIMessage['parts'][number]) {
  return (
    part.type === 'text' &&
    part.providerMetadata?.openai?.phase === 'commentary'
  );
}

export function classifyPart(
  part: UIMessage['parts'][number],
): TimelineNodeKind | null {
  if (isStaticToolUIPart(part)) return 'tool';
  if (part.type === 'dynamic-tool') return 'dynamic-tool';
  if (part.type === 'reasoning' && 'text' in part && part.text) {
    return 'reasoning';
  }
  return null;
}

function extractUrlCitations(part: TextUIPart): UrlCitation[] {
  return (part.citations ?? []).filter(
    (citation): citation is UrlCitation => citation.source.sourceType === 'url',
  );
}

function groupParts(parts: UIMessage['parts']): GroupedSegment[] {
  // A source a text citation draws inline is not drawn again on its own.
  const citedInline = new Set(
    parts.flatMap((part) =>
      isTextUIPart(part) && !isCommentaryTextPart(part)
        ? extractUrlCitations(part).map(({ source }) => source.url)
        : [],
    ),
  );
  const segments: GroupedSegment[] = [];
  parts.forEach((part, idx) => {
    const nodeKind = classifyPart(part);
    const last = segments.at(-1);
    if (nodeKind) {
      segments.push({ kind: nodeKind, part, idx });
    } else if (isTextUIPart(part)) {
      const kind = isCommentaryTextPart(part) ? 'commentary' : 'text';
      if (last?.kind === kind) last.parts.push({ part, idx });
      else segments.push({ kind, parts: [{ part, idx }] });
    } else if (part.type === 'file') {
      segments.push({ kind: 'file', part, idx });
    } else if (part.type === 'source-url' && !citedInline.has(part.url)) {
      if (last?.kind === 'source') last.parts.push({ part, idx });
      else segments.push({ kind: 'source', parts: [{ part, idx }] });
    }
  });
  return segments;
}

/**
 * A message's parts as the screen draws them, and its sources numbered from 1
 * in the order it shows them: a text's citations where they sit, and a
 * source-url part where it stands, unless a text citation draws it inline.
 * Consecutive text parts are one text: a provider may split a paragraph into
 * several parts (@ai-sdk/anthropic gives each cited span its own), so each
 * citation's offset moves by the length joined before its part, and a citation
 * with no offset covers its own part.
 */
export function buildMessageTrajectory(parts: UIMessage['parts']): {
  segments: MessageTrajectorySegment[];
  sources: AnswerSource[];
} {
  const sources = new Map<string, AnswerSource>();
  const sourceFor = (url: string, title: string | undefined) => {
    const known = sources.get(url);
    if (known) return known;
    const source: AnswerSource = {
      number: sources.size + 1,
      url,
      title,
      citations: [],
      parts: [],
    };
    sources.set(url, source);
    return source;
  };

  const segments = groupParts(parts).map(
    (segment): MessageTrajectorySegment => {
      if (segment.kind === 'source')
        return {
          kind: 'source',
          parts: segment.parts.map((at) => ({
            ...at,
            source: sourceFor(at.part.url, at.part.title),
          })),
        };
      if (segment.kind !== 'text') return segment;
      let text = '';
      const citations: UrlCitation[] = [];
      for (const { part } of segment.parts) {
        const start = text.length;
        for (const citation of extractUrlCitations(part))
          citations.push({
            ...citation,
            startIndex: start + (citation.startIndex ?? 0),
            endIndex: start + (citation.endIndex ?? part.text.length),
          });
        text += part.text;
      }
      return {
        ...segment,
        answer: {
          text,
          citations: citationsInReadingOrder(text, citations).map(
            ({ at, citation }) => {
              const source = sourceFor(
                citation.source.url,
                citation.source.title,
              );
              source.citations.push(citation);
              return { at, citation, source };
            },
          ),
        },
      };
    },
  );
  for (const part of parts)
    if (part.type === 'source-url')
      sourceFor(part.url, part.title).parts.push(part);

  return { segments, sources: [...sources.values()] };
}

export function getSegmentKey(
  segment: MessageTrajectorySegment,
  fallback: number,
): number {
  if ('parts' in segment) return segment.parts[0]?.idx ?? fallback;
  return segment.idx;
}
