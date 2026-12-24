import type { SourceUrlUIPart, TextUIPart, UIMessage } from 'ai';
import { isStaticToolUIPart, isTextUIPart, isToolUIPart } from 'ai';

import { citationsInReadingOrder } from '../citation-order.ts';
import type { AnswerSource, AnswerText, UrlCitation } from '../citations.ts';

export type TimelineNodeKind = 'tool' | 'dynamic-tool' | 'reasoning';

type TextPartAt = { part: TextUIPart; idx: number };
type PartAt = { part: UIMessage['parts'][number]; idx: number };

export type MessageTrajectorySegment =
  | { kind: 'text'; parts: TextPartAt[]; answer: AnswerText }
  | { kind: 'preamble'; parts: TextPartAt[] }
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

function isCommentary(part: TextUIPart) {
  const providers: Partial<TextUIPart['providerMetadata']> =
    part.providerMetadata;
  return providers?.openai?.phase === 'commentary';
}

/**
 * The indexes of the text parts that are preambles: the model's narration of
 * a tool call it is about to make. A run of consecutive text parts is one
 * preamble when a tool call follows it before its step ends, and no citation
 * or source-url sits in it or between it and that call. The answer never is
 * one, since no tool call follows it in its step. An OpenAI commentary run
 * that ends the parts is one before its tool call arrives.
 */
function findPreambles(parts: UIMessage['parts']): Set<number> {
  const preambles = new Set<number>();
  let toolFollows = false;
  let last = parts.length - 1;
  while (last >= 0) {
    const part = parts[last];
    if (!isTextUIPart(part)) {
      if (isToolUIPart(part)) toolFollows = true;
      else if (part.type === 'step-start' || part.type === 'source-url')
        toolFollows = false;
      last--;
      continue;
    }
    let first = last;
    while (first > 0 && isTextUIPart(parts[first - 1])) first--;
    const run = parts.slice(first, last + 1).filter(isTextUIPart);
    const cited = run.some((text) => extractUrlCitations(text).length > 0);
    const heldCommentary =
      run.every(isCommentary) &&
      parts.slice(last + 1).every(({ type }) => type === 'step-start');
    if (!cited && (toolFollows || heldCommentary))
      for (let idx = first; idx <= last; idx++) preambles.add(idx);
    if (cited) toolFollows = false;
    last = first - 1;
  }
  return preambles;
}

function groupParts(parts: UIMessage['parts']): GroupedSegment[] {
  // A source a text citation draws inline is not drawn again on its own.
  const citedInline = new Set(
    parts.flatMap((part) =>
      isTextUIPart(part)
        ? extractUrlCitations(part).map(({ source }) => source.url)
        : [],
    ),
  );
  const preambles = findPreambles(parts);
  const segments: GroupedSegment[] = [];
  parts.forEach((part, idx) => {
    const nodeKind = classifyPart(part);
    const last = segments.at(-1);
    if (nodeKind) {
      segments.push({ kind: nodeKind, part, idx });
    } else if (isTextUIPart(part)) {
      const kind = preambles.has(idx) ? 'preamble' : 'text';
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
