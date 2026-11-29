import type { ChatStatus, UIMessage } from 'ai';
import { type ComponentType, createContext, use } from 'react';

import type { GenAIInteractiveElement } from '../../components/InteractiveResponse.tsx';
import type { ImageUrlCheck } from '../../elements/markdown-image.tsx';
import { useAgentStatus } from '../agent-context.tsx';
import type { UrlCitation } from '../citations.ts';
import { isRunning } from '../running.ts';

export type MessagesContextValue = {
  messages: UIMessage[];
  elements?: GenAIInteractiveElement[];
  /** Draws a text citation; react-genai's CitationPill when absent. */
  citation?: ComponentType<{ citation: UrlCitation; index: number }>;
  /** Decides whether a remote image in an answer loads; without it none loads. */
  imageUrlCheck?: ImageUrlCheck;
  status?: ChatStatus;
};

type MessageItemContextValue = {
  message: UIMessage;
  index: number;
  /** The run is writing this message: the last one, an assistant message, while the chat runs. */
  running: boolean;
};

export const MessagesContext = createContext<MessagesContextValue | undefined>(
  undefined,
);
export const MessageItemContext = createContext<
  MessageItemContextValue | undefined
>(undefined);

export function useMessagesContext() {
  const ctx = use(MessagesContext);
  if (!ctx) {
    throw new Error(
      'useMessagesContext must be used within <CompactMessages.Root>',
    );
  }
  return ctx;
}

/**
 * The agent's `{ status, running }`, or, when `<CompactMessages.Root>` was given
 * `status=`, that status and `running` read from it alone: a host's status is
 * not the agent's, so ChatManager's runner is not in it.
 */
export function useMessagesStatus() {
  const ctx = use(MessagesContext);
  const agent = useAgentStatus();
  // Soft fallback: status is derivable from agent context, so we don't
  // force callers to wrap in <CompactMessages.Root> or pass status= just to read it.
  if (ctx?.status === undefined) return agent;
  return { status: ctx.status, running: isRunning(ctx.status, false) };
}

export function useMessageItem() {
  const ctx = use(MessageItemContext);
  if (!ctx) {
    throw new Error(
      'useMessageItem must be used within <CompactMessages.Item>',
    );
  }
  return ctx;
}
