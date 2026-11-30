import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@zukhruf/shadcn';
import type { ToolUIPart } from 'ai';
import { getStaticToolName, isStaticToolUIPart } from 'ai';
import { cn } from 'cn';
import { type ReactNode, createContext, use } from 'react';

import { CitationPill } from '../../../components/CitationPill.tsx';
import { DynamicToolDebug } from '../../../components/tool-debug.tsx';
import { Response } from '../../../elements/Response.tsx';
import { useGenaiMessages } from '../../../i18n/provider.tsx';
import {
  isActiveClientInputTool,
  resolveToolEntry,
} from '../../../tools/helpers.ts';
import type { ToolLabel } from '../../../tools/registry.ts';
import { useAgent } from '../../agent-context.tsx';
import {
  AssistantTextPart,
  MessageAttachmentPart,
  SLIDE_UP_ANIMATED,
  ToolPartContent,
  useShowDebug,
} from '../../message-parts.tsx';
import { isToolAborted } from '../../tool-abort.ts';
import { useUploadReceipts } from '../../use-upload-receipts.ts';
import type { MessagesContextValue } from '../messages-context.ts';
import { useMessageItem, useMessagesStatus } from '../messages-context.ts';
import { resolveToolLabel } from '../resolve-tool-label.ts';
import { ToolLabelBlock } from '../tool-label.tsx';
import type { MessageTrajectorySegment } from '../trajectory-segments.ts';

function SegmentText({
  segment,
  elements,
  className,
}: {
  segment: Extract<MessageTrajectorySegment, { kind: 'text' }>;
  elements?: MessagesContextValue['elements'];
  className?: string;
}) {
  return (
    <AssistantTextPart
      text={segment.answer}
      state={segment.parts.at(-1)?.part.state}
      elements={elements}
      className={className}
    />
  );
}

function SegmentFile({
  segment,
}: {
  segment: Extract<MessageTrajectorySegment, { kind: 'file' }>;
}) {
  const { part } = segment;
  if (part.type !== 'file') return null;
  return (
    <MessageAttachmentPart
      filename={part.filename}
      mediaType={part.mediaType}
      url={part.url}
    />
  );
}

function SegmentSource({
  segment,
}: {
  segment: Extract<MessageTrajectorySegment, { kind: 'source' }>;
}) {
  return (
    <span>
      {segment.parts.map(({ part, idx, source }) => (
        <CitationPill
          key={`source-${idx}`}
          source={{ url: part.url, title: part.title }}
          index={source.number}
        />
      ))}
    </span>
  );
}

function SegmentReasoning({
  segment,
}: {
  segment: Extract<MessageTrajectorySegment, { kind: 'reasoning' }>;
}) {
  const { running } = useMessageItem();
  const { status } = useMessagesStatus();
  const { part } = segment;
  if (part.type !== 'reasoning') return null;

  return (
    <div className="text-muted-foreground text-xs">
      <Response
        animated={SLIDE_UP_ANIMATED}
        isAnimating={
          running && status === 'streaming' && part.state === 'streaming'
        }
      >
        {part.text}
      </Response>
    </div>
  );
}

/**
 * The model's narration of its next tool call, muted beside the steps, in its
 * own words. It renders as answer text does, with the host's elements and
 * image check; a preamble never holds a citation.
 */
function SegmentPreamble({
  segment,
  elements,
  className,
}: {
  segment: Extract<MessageTrajectorySegment, { kind: 'preamble' }>;
  elements?: MessagesContextValue['elements'];
  className?: string;
}) {
  return (
    <div dir="auto">
      <AssistantTextPart
        text={{
          text: segment.parts.map(({ part }) => part.text).join(''),
          citations: [],
        }}
        state={segment.parts.at(-1)?.part.state}
        elements={elements}
        className={cn('text-muted-foreground', className)}
      />
    </div>
  );
}

function SegmentDynamicTool({
  segment,
}: {
  segment: Extract<MessageTrajectorySegment, { kind: 'dynamic-tool' }>;
}) {
  const showDebug = useShowDebug();
  if (!showDebug) return null;
  const { part } = segment;
  if (part.type !== 'dynamic-tool') return null;
  return <DynamicToolDebug part={part} />;
}

type ToolSegmentContextValue = {
  part: ToolUIPart;
  label: ToolLabel | undefined;
  aborted: boolean;
  activeClientInput: boolean;
  defaultOpen: boolean;
};

const ToolSegmentContext = createContext<ToolSegmentContextValue | null>(null);

export function useToolSegment() {
  const context = use(ToolSegmentContext);
  if (!context) {
    throw new Error('Segment.Tool* parts must be rendered within Segment.Tool');
  }
  return context;
}

function SegmentTool({
  segment,
  children,
}: {
  segment: Extract<MessageTrajectorySegment, { kind: 'tool' }>;
  children?: ReactNode;
}) {
  const agent = useAgent();
  const { running } = useMessageItem();
  const t = useGenaiMessages();
  const receipts = useUploadReceipts();
  const { part: toolPart } = segment;
  if (!isStaticToolUIPart(toolPart)) return null;
  const { toolEntry } = resolveToolEntry(toolPart, agent.registry);
  const activeClientInput = isActiveClientInputTool(toolEntry, toolPart.state);
  const aborted = !activeClientInput && isToolAborted(toolPart, running);
  const baseLabel = resolveToolLabel(toolPart, toolEntry, receipts, t);
  const label = aborted
    ? {
        ...(baseLabel ?? { name: getStaticToolName(toolPart) }),
        isError: true,
        detail: t('steps.cancelledByUser'),
      }
    : baseLabel;
  const defaultOpen =
    toolPart.state === 'approval-requested' ||
    (toolEntry?.static === false &&
      !!toolEntry?.requiresUserInput &&
      !activeClientInput);

  return (
    <ToolSegmentContext
      value={{ part: toolPart, label, aborted, activeClientInput, defaultOpen }}
    >
      {children ?? <SegmentToolDisclosure />}
    </ToolSegmentContext>
  );
}

function SegmentToolContent() {
  const { part, activeClientInput } = useToolSegment();
  if (activeClientInput) return null;
  return <ToolPartContent part={part} />;
}

function SegmentToolDisclosure({ children }: { children?: ReactNode }) {
  const { part, label, defaultOpen } = useToolSegment();
  if (!label) {
    return (
      <div className="min-w-0 flex-1">
        <SegmentToolContent />
      </div>
    );
  }

  // A step waiting for approval opens so its Approve and Deny show; the key
  // remounts it closed once the user answers.
  return (
    <Collapsible
      key={part.state === 'approval-requested' ? 'awaiting-approval' : 'step'}
      defaultOpen={defaultOpen}
      className="flex min-w-0 flex-1 flex-col"
    >
      <CollapsibleTrigger className="cursor-pointer">
        <ToolLabelBlock label={label} state={part.state} part={part}>
          {children}
        </ToolLabelBlock>
      </CollapsibleTrigger>
      <CollapsibleContent className="mb-2">
        <SegmentToolContent />
      </CollapsibleContent>
    </Collapsible>
  );
}

export const Segment = {
  Text: SegmentText,
  File: SegmentFile,
  Source: SegmentSource,
  Reasoning: SegmentReasoning,
  Preamble: SegmentPreamble,
  DynamicTool: SegmentDynamicTool,
  Tool: SegmentTool,
  ToolDisclosure: SegmentToolDisclosure,
  ToolContent: SegmentToolContent,
};
