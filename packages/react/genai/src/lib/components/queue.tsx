import { Button } from '@zukhruf/shadcn';
import { cn } from 'cn';
import { ListPlus, PackageIcon, Trash2 } from 'lucide-react';
import type { ReactNode } from 'react';

import { PersistedPromptText } from '@deepagents/react-input/browser';

import { useMessageQueue } from '../chat/agent-context.tsx';
import { pastedTextLabel, useGenaiMessages } from '../i18n/provider.tsx';

function MessageQueueRoot({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'border-border flex flex-col border-b px-2 py-1.5',
        className,
      )}
    >
      {children}
    </div>
  );
}

/** Says the queue waits after an interrupt, with Resume; renders nothing otherwise. */
function MessageQueuePaused({ className }: { className?: string }) {
  const { paused, resume } = useMessageQueue();
  const t = useGenaiMessages();
  if (!paused) return null;
  return (
    <div
      className={cn(
        'text-muted-foreground flex items-center gap-2 px-2 py-1.5 text-sm',
        className,
      )}
    >
      <span className="min-w-0 flex-1 truncate">{t('queue.paused')}</span>
      <Button
        type="button"
        size="xs"
        variant="outline"
        onClick={() => void resume()}
      >
        {t('queue.resume')}
      </Button>
    </div>
  );
}

function MessageQueueItem({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex items-center gap-2 px-2 py-1.5', className)}>
      {children}
    </div>
  );
}

function MessageQueueIcon({ className }: { className?: string }) {
  return (
    <ListPlus
      className={cn('text-muted-foreground size-3.5 shrink-0', className)}
    />
  );
}

function MessageQueueText({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  const t = useGenaiMessages();
  return (
    <span className={cn('min-w-0 flex-1 truncate text-sm', className)}>
      {typeof children === 'string' ? (
        <PersistedPromptText
          text={children}
          skillIcon={
            <PackageIcon aria-hidden="true" className="size-3.5 self-center" />
          }
          pastedTextLabel={pastedTextLabel(t)}
        />
      ) : (
        children
      )}
    </span>
  );
}

function MessageQueueRemove({
  onClick,
  className,
}: {
  onClick: () => void;
  className?: string;
}) {
  const t = useGenaiMessages();
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'text-muted-foreground hover:text-foreground shrink-0 rounded p-1 transition-colors',
        className,
      )}
      aria-label={t('queue.remove')}
    >
      <Trash2 className="size-3.5" />
    </button>
  );
}

export const MessageQueue = {
  Root: MessageQueueRoot,
  Paused: MessageQueuePaused,
  Item: MessageQueueItem,
  Icon: MessageQueueIcon,
  Text: MessageQueueText,
  Remove: MessageQueueRemove,
};
