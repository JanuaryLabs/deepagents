import type { Citation, SourceUrlUIPart, UIMessage } from 'ai';

import { buildMessageTrajectory } from './trajectory/trajectory-segments.ts';

export interface CitationSource {
  url: string;
  title?: string;
  /** The line under the title, such as a journal, a product or a site name. */
  description?: string;
}

/** A citation of a web page, the only kind react-genai draws. */
export type UrlCitation = Citation & {
  source: Extract<Citation['source'], { sourceType: 'url' }>;
};

/** One source of an answer, with the AI SDK objects that back it. */
export interface AnswerSource {
  /** From 1 per answer, in the order the answer shows its sources. */
  number: number;
  url: string;
  title?: string;
  /** The answer text's citations of this source. */
  citations: UrlCitation[];
  /** The answer's source-url parts of this source. */
  parts: SourceUrlUIPart[];
}

/** A citation at the offset of its answer text where it sits. */
export interface PlacedCitation {
  at: number;
  citation: UrlCitation;
  source: AnswerSource;
}

/**
 * One run of an answer's consecutive text parts, as the screen draws it: one
 * Markdown text, its citations in reading order.
 */
export interface AnswerText {
  text: string;
  citations: PlacedCitation[];
}

export interface Answer {
  texts: AnswerText[];
  sources: AnswerSource[];
}

/**
 * An answer's texts and sources, numbered as the screen draws its pills. A
 * preamble, the model's narration of its next tool call, is not in it.
 */
export function extractAnswer(message: UIMessage): Answer {
  const { segments, sources } = buildMessageTrajectory(message.parts);
  return {
    texts: segments.flatMap((segment) =>
      segment.kind === 'text' ? [segment.answer] : [],
    ),
    sources,
  };
}

/** The text with what `mark` returns for each citation, where it sits. */
export function markCitations(
  text: AnswerText,
  mark: (placed: PlacedCitation) => string,
): string {
  return text.citations
    .toReversed()
    .reduce(
      (marked, placed) =>
        `${marked.slice(0, placed.at)}${mark(placed)}${marked.slice(placed.at)}`,
      text.text,
    );
}
