import { cn } from 'cn';
import { Braces, Check, Copy, RefreshCw } from 'lucide-react';
import type { ReactNode } from 'react';

import { ChatActionButton } from '../../../components/ChatAction.tsx';
import { formatAnswerAsText } from '../../../copy/answer-text.ts';
import { useGenaiMessages } from '../../../i18n/provider.tsx';
import { useCopyFeedback } from '../../../ui/use-copy-feedback.ts';
import { useAgentMessages } from '../../agent-context.tsx';
import {
  useMessageItem,
  useMessagesContext,
  useMessagesStatus,
} from '../messages-context.ts';

function useMessageComplete() {
  const { index, running } = useMessageItem();
  const { messages } = useMessagesContext();
  const { status } = useMessagesStatus();
  const isLastMessage = index === messages.length - 1;
  return !(running || (isLastMessage && status === 'error'));
}

/** Whether React draws nothing for `node`: no value, a boolean, or a list of only these. */
function isEmptyNode(node: ReactNode): boolean {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return true;
  }
  return (
    typeof node === 'object' &&
    Symbol.iterator in node &&
    Array.from(node).every(isEmptyNode)
  );
}

export function MessagesActions({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  const complete = useMessageComplete();
  if (!complete || isEmptyNode(children)) return null;

  return (
    <div className={cn('mt-1 flex items-center gap-0.5', className)}>
      {children}
    </div>
  );
}

export function CopyAssistantMessageAction({
  className,
}: {
  className?: string;
}) {
  const { message } = useMessageItem();
  const { elements = [] } = useMessagesContext();
  const [copied, copy] = useCopyFeedback();
  const t = useGenaiMessages();

  return (
    <ChatActionButton
      aria-label={t(copied ? 'message.copied' : 'message.copy')}
      className={cn('p-1.5', className)}
      onClick={() => void copy(formatAnswerAsText(message, elements))}
      icon={
        copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />
      }
    />
  );
}

export function RegenerateAction({ className }: { className?: string }) {
  const { message } = useMessageItem();
  const { regenerate } = useAgentMessages();
  const t = useGenaiMessages();

  return (
    <ChatActionButton
      aria-label={t('message.regenerate')}
      className={cn('p-1.5', className)}
      onClick={() => void regenerate({ messageId: message.id })}
      icon={<RefreshCw className="size-3.5" />}
    />
  );
}

export function CopyAssistantMessageJsonAction({
  className,
}: {
  className?: string;
}) {
  const { message } = useMessageItem();
  const [copied, copy] = useCopyFeedback();
  const t = useGenaiMessages();

  return (
    <ChatActionButton
      aria-label={t(copied ? 'message.copied' : 'message.copyDebugJson')}
      className={cn('p-1.5', className)}
      onClick={() => void copy(JSON.stringify(message, null, 2))}
      icon={
        copied ? (
          <Check className="size-3.5" />
        ) : (
          <Braces className="size-3.5" />
        )
      }
    />
  );
}
