import { Attachment } from '@zukhruf/shadcn';
import type { TextUIPart, ToolUIPart } from 'ai';
import { cn } from 'cn';
import type {
  Delete,
  Emphasis,
  Heading,
  Link,
  LinkReference,
  Nodes,
  Paragraph,
  PhrasingContent,
  Root,
  Strong,
  TableCell,
} from 'mdast';
import { createContext, use, useMemo } from 'react';
import { defaultRemarkPlugins } from 'streamdown';
import { CONTINUE, SKIP, visit } from 'unist-util-visit';

import { CitationPill } from '../components/CitationPill.tsx';
import {
  type GenAIInteractiveElement,
  InteractiveResponse,
} from '../components/InteractiveResponse.tsx';
import { ToolDebug } from '../components/tool-debug.tsx';
import { useGenaiMessages } from '../i18n/provider.tsx';
import { RenderPart } from '../renderers/render-part.tsx';
import { useAgent } from './agent-context.tsx';
import {
  type AnswerText,
  type PlacedCitation,
  markCitations,
} from './citations.ts';
import {
  type MessagesContextValue,
  useMessageItem,
  useMessagesContext,
  useMessagesStatus,
} from './trajectory/messages-context.ts';

export const SLIDE_UP_ANIMATED = { animation: 'slideUp' } as const;

type MessageAttachmentPartProps = {
  filename?: string;
  mediaType: string;
  url: string;
};

function ImageFilePart({ filename, url }: { filename?: string; url: string }) {
  const t = useGenaiMessages();
  return (
    <img
      src={url}
      alt={filename ?? t('attachment.image')}
      className="max-h-64 rounded-md border object-contain"
    />
  );
}

function FileAttachmentPart({
  filename,
  mediaType,
  url,
}: {
  filename?: string;
  mediaType: string;
  url?: string;
}) {
  const t = useGenaiMessages();
  const name =
    filename === undefined || filename === ''
      ? t('attachment.untitled')
      : filename;
  const player = url?.startsWith('data:') ? null : url !== undefined &&
    url !== '' &&
    mediaType.startsWith('video/') ? (
    <video
      controls
      playsInline
      preload="metadata"
      src={url}
      aria-label={name}
      className="max-h-96 w-full rounded-md bg-black"
    >
      {/* The user's own attachment has no caption source; the empty track
          satisfies jsx-a11y-x/media-has-caption. */}
      <track kind="captions" />
    </video>
  ) : url !== undefined && url !== '' && mediaType.startsWith('audio/') ? (
    <audio
      controls
      preload="metadata"
      src={url}
      aria-label={name}
      className="w-full"
    >
      <track kind="captions" />
    </audio>
  ) : null;
  return (
    <Attachment className="bg-muted/30 block w-full rounded-md p-3 text-sm text-inherit">
      {player}
      <div className={player ? 'mt-2' : undefined}>
        <strong>{t('attachment.file')}</strong> {name} ({mediaType})
        {url !== undefined && url !== '' ? (
          <>
            {' '}
            <a href={url} download={filename} className="underline">
              {t('attachment.download')}
            </a>
          </>
        ) : null}
      </div>
    </Attachment>
  );
}

export function MessageAttachmentPart({
  filename,
  mediaType,
  url,
}: MessageAttachmentPartProps) {
  return mediaType.split('/')[0] === 'image' ? (
    <ImageFilePart filename={filename} url={url} />
  ) : (
    <FileAttachmentPart filename={filename} mediaType={mediaType} url={url} />
  );
}

// The tag a text citation takes in the markdown, so it renders inline in its
// sentence through the same element path as a host's elements.
const CITATION_TAG = 'genai-citation';

type TextCitations = {
  citations: readonly (PlacedCitation | undefined)[];
  HostCitation: MessagesContextValue['citation'];
};

// The citations of the text being rendered, for the citation tags inside it.
const TextCitationsContext = createContext<TextCitations | null>(null);

function CitationAt(props: Record<string, unknown>) {
  const cited = use(TextCitationsContext);
  if (!cited)
    throw new Error('A citation tag is drawn only inside AssistantTextPart');
  // The model's own text may hold a citation tag that places no citation.
  const placed = cited.citations[Number(props.citation)];
  if (!placed) return null;
  const { citation, source } = placed;
  if (cited.HostCitation)
    return <cited.HostCitation citation={citation} index={source.number} />;
  return (
    <CitationPill
      source={{ url: citation.source.url, title: citation.source.title }}
      index={source.number}
    >
      {citation.citedText !== undefined && citation.citedText !== '' ? (
        <blockquote dir="auto">{citation.citedText}</blockquote>
      ) : null}
    </CitationPill>
  );
}

const CITATION_ELEMENT: GenAIInteractiveElement = {
  name: CITATION_TAG,
  allowedAttributes: ['citation'],
  component: CitationAt,
};

// A pill is an atomic inline, so the browser may break the line on either side
// of it: the period after it then starts the next line alone, or the pill
// starts a line cut from its word (#6206). As footnote marks are set, the word
// before the pills of one place, the pills and the closing punctuation right
// after them form one group that does not wrap. A group cannot break even where
// overflow-wrap would, so a word longer than GLUED_WORD_LIMIT UTF-16 units stays
// out: 16 of the widest glyphs (CJK, Cyrillic capitals, about 14px each) and
// three pills come to 285px, inside a 320px column's 296px. The group is made
// in the markdown tree, not in the text, so streamdown's text-direction count
// sees no more tag letters.
const CITATION_GROUP_TAG = 'genai-citation-group';
const CLOSING_PUNCTUATION = /^[.,;:!?)\]»،؛؟۔]+/u;
const LAST_WORD = /\S+$/u;
const GLUED_WORD_LIMIT = 16;

interface CitationGroupNode {
  type: 'citationGroup';
  data: { hName: string };
  children: PhrasingContent[];
}

declare module 'mdast' {
  interface PhrasingContentMap {
    citationGroup: CitationGroupNode;
  }

  interface RootContentMap {
    citationGroup: CitationGroupNode;
  }
}

// A host element written where a citation would be (Meddit's no-source chip,
// #6273) breaks a line the same way, so every declared element inline in a
// sentence is grouped as a pill is. normalizeStreamdownChildren makes four
// inline html nodes of a declared self-closing tag in a sentence:
// <span><name …></name></span>. A paired element, which holds text of its
// own, and an element alone on its line, which is a block, take other shapes.
const MARKER_HTML_LENGTH = 4;
const OPENING_TAG = /^<([\w-]+)(?:\s[^>]*)?>$/;

function isMarkerAt(
  children: readonly PhrasingContent[],
  at: number,
  names: ReadonlySet<string>,
): boolean {
  const [open, tag, close, closeSpan] = children
    .slice(at, at + MARKER_HTML_LENGTH)
    .map((node) => (node.type === 'html' ? node.value : undefined));
  const name = tag === undefined ? undefined : OPENING_TAG.exec(tag)?.[1];
  return (
    open === '<span>' &&
    name !== undefined &&
    names.has(name) &&
    close === `</${name}>` &&
    closeSpan === '</span>'
  );
}

// The nodes whose children are sentence text, where a citation tag can sit.
type PhrasingParent =
  | Paragraph
  | Heading
  | TableCell
  | Emphasis
  | Strong
  | Delete
  | Link
  | LinkReference;

const PHRASING_PARENTS: ReadonlySet<string> = new Set<PhrasingParent['type']>([
  'paragraph',
  'heading',
  'tableCell',
  'emphasis',
  'strong',
  'delete',
  'link',
  'linkReference',
]);

function isPhrasingParent(node: Nodes): node is PhrasingParent {
  return PHRASING_PARENTS.has(node.type);
}

function groupCitationRuns(
  children: PhrasingContent[],
  names: ReadonlySet<string>,
) {
  for (let at = 0; at < children.length; at++) {
    let end = at;
    while (isMarkerAt(children, end, names)) end += MARKER_HTML_LENGTH;
    if (end === at) continue;
    const grouped = children.slice(at, end);
    const previous = at > 0 ? children.at(at - 1) : undefined;
    const word =
      previous?.type === 'text'
        ? LAST_WORD.exec(previous.value)?.[0]
        : undefined;
    if (
      previous?.type === 'text' &&
      word !== undefined &&
      word !== '' &&
      word.length <= GLUED_WORD_LIMIT
    ) {
      grouped.unshift({ type: 'text', value: word });
      previous.value = previous.value.slice(0, -word.length);
      if (!previous.value) at--;
    }
    const next = children.at(end);
    const punctuation =
      next?.type === 'text'
        ? CLOSING_PUNCTUATION.exec(next.value)?.[0]
        : undefined;
    if (
      next?.type === 'text' &&
      punctuation !== undefined &&
      punctuation !== ''
    ) {
      grouped.push({ type: 'text', value: punctuation });
      next.value = next.value.slice(punctuation.length);
      if (!next.value) end++;
    }
    // Inside a bare <span>, as the normalizer places an inline element, so
    // MarkdownParagraph keeps the sentence a <p>.
    children.splice(at, end - at, {
      type: 'citationGroup',
      data: { hName: 'span' },
      children: [
        {
          type: 'citationGroup',
          data: { hName: CITATION_GROUP_TAG },
          children: grouped,
        },
      ],
    });
  }
}

function groupCitations({ names }: { names: ReadonlySet<string> }) {
  return (tree: Root) => {
    visit(tree, (node) => {
      if (node.type === 'citationGroup') return SKIP;
      if (isPhrasingParent(node)) groupCitationRuns(node.children, names);
      return CONTINUE;
    });
  };
}

const CITATION_GROUP_ELEMENT: GenAIInteractiveElement = {
  name: CITATION_GROUP_TAG,
  allowedAttributes: [],
  component: ({ children }) => (
    <span className="whitespace-nowrap">{children}</span>
  ),
};

export function AssistantTextPart({
  text,
  state,
  elements,
  className,
}: {
  text: AnswerText;
  /** The AI SDK's state of the text's last part: only a part still streaming animates. */
  state: TextUIPart['state'];
  elements?: GenAIInteractiveElement[];
  className?: string;
}) {
  const { running } = useMessageItem();
  const { status } = useMessagesStatus();
  const { citation: HostCitation, imageUrlCheck } = useMessagesContext();

  const cited = useMemo<TextCitations>(
    () => ({ citations: text.citations, HostCitation }),
    [text.citations, HostCitation],
  );
  const hasCitations = text.citations.length > 0;
  const { withCitations, remarkPlugins } = useMemo(() => {
    const markers = [
      ...(elements ?? []),
      ...(hasCitations ? [CITATION_ELEMENT] : []),
    ];
    if (markers.length === 0)
      return { withCitations: elements, remarkPlugins: undefined };
    const grouping: [
      typeof groupCitations,
      Parameters<typeof groupCitations>[0],
    ] = [groupCitations, { names: new Set(markers.map(({ name }) => name)) }];
    return {
      withCitations: [...markers, CITATION_GROUP_ELEMENT],
      remarkPlugins: [...Object.values(defaultRemarkPlugins), grouping],
    };
  }, [hasCitations, elements]);

  return (
    <TextCitationsContext value={cited}>
      <div className={cn('text-sm', className)}>
        <InteractiveResponse
          data-answer=""
          elements={withCitations}
          remarkPlugins={remarkPlugins}
          imageUrlCheck={imageUrlCheck}
          animated={SLIDE_UP_ANIMATED}
          isAnimating={
            running && status === 'streaming' && state === 'streaming'
          }
        >
          {markCitations(
            text,
            (placed) =>
              `<${CITATION_TAG} citation="${text.citations.indexOf(placed)}" />`,
          )}
        </InteractiveResponse>
      </div>
    </TextCitationsContext>
  );
}

export function ToolPartContent({ part }: { part: ToolUIPart }) {
  const showDebug = useShowDebug();
  return (
    <>
      {showDebug && <ToolDebug part={part} />}
      <RenderPart part={part} />
    </>
  );
}

export function useShowDebug(): boolean {
  const { debugMode } = useAgent();
  return !!debugMode;
}
