import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  toast,
} from '@zukhruf/shadcn';
import { APICallError } from 'ai';
import { cn } from 'cn';
import {
  Loader2Icon,
  MicIcon,
  Paperclip,
  Plus,
  SquareIcon,
  XIcon,
} from 'lucide-react';
import { type ComponentProps, useEffect, useRef, useState } from 'react';

import {
  Composer,
  type ComposerAttachFilesProps,
  type ComposerAttachmentsProps,
  type ComposerContentProps,
  type ComposerEditorProps,
  type ComposerPopupProps,
  type ComposerRootProps,
  type ComposerToolbarProps,
  type DictationErrorCode,
  type DictationState,
  useComposer,
  useComposerDictation,
} from '@deepagents/react-input/browser';

import {
  useAgent,
  useAgentMeta,
  useAgentStatus,
  useChatManager,
  useMessageQueue,
} from '../chat/agent-context.tsx';
import type { TurnRefusal } from '../chat/chat-manager.ts';
import { TurnRefusedError } from '../chat/turn-refused-error.ts';
import {
  type GenaiTranslate,
  pastedTextLabel,
  useGenaiMessages,
} from '../i18n/provider.tsx';
import { ChatActionButton } from './ChatAction.tsx';
import { SubmitButton } from './SubmitButton.tsx';

/** The catalog gives these words; a host still labels its own instance. */
type InstanceWords<Props, Words extends keyof Props> = Omit<Props, Words> &
  Partial<Pick<Props, Words>>;

type PausedSubmitChoice = 'clear' | 'send';

/**
 * Wraps `Composer.Root`. A send while an interrupt holds the queue and no
 * answer runs first asks whether to clear the queued messages; closing that
 * dialog sends nothing and gives the draft back. A turn the server refuses
 * comes back into the composer while it is untouched, and the composer's
 * error reports it, in place of the chat's: its own send's, and through
 * `refusedTurn` a prefill's or a queued follow-up's.
 */
function ChatComposerProvider({
  className,
  maxExpandedTextChars,
  maxUploadBytes,
  submitErrorMessage: hostSubmitErrorMessage,
  onSubmit,
  children,
  ...props
}: InstanceWords<
  Omit<
    ComposerRootProps,
    | 'submitFailedMessage'
    | 'submitErrorMessage'
    | 'unsupportedFileMessage'
    | 'unknownCommandMessage'
    | 'attachmentLabel'
    | 'pastedTextLabel'
    | 'missingAttachmentMessage'
    | 'expandedTextLimit'
    | 'fileSizeLimit'
  >,
  'editorAriaLabel'
> & {
  /** Refuses a send whose prompt, its pasted content expanded, is longer. */
  maxExpandedTextChars?: number;
  /** Refuses a picked, pasted or dropped file of more bytes, such as discovery's `capabilities.uploads.maxBytes`. */
  maxUploadBytes?: number;
  /** The host's words for a failed send, such as a `TurnRefusedError`; `undefined` keeps `useSubmitErrorMessage`'s. */
  submitErrorMessage?: (error: Error) => string | undefined;
}) {
  const { hasSubmitted } = useAgentMeta();
  const t = useGenaiMessages();
  const catalogSubmitErrorMessage = useSubmitErrorMessage();
  const submitErrorMessage = (error: Error) =>
    hostSubmitErrorMessage?.(error) ?? catalogSubmitErrorMessage(error);
  const queue = useMessageQueue();
  const { status } = useAgentStatus();
  const [pausedSubmit, setPausedSubmit] = useState<{
    count: number;
    choice: PromiseWithResolvers<PausedSubmitChoice>;
    open: boolean;
  }>();
  const manager = useChatManager();
  const send = (...submission: Parameters<NonNullable<typeof onSubmit>>) => {
    const idle = status !== 'submitted' && status !== 'streaming';
    if (!queue.paused || !idle) return onSubmit?.(...submission);
    const choice = Promise.withResolvers<PausedSubmitChoice>();
    setPausedSubmit({ count: queue.messages.length, choice, open: true });
    return choice.promise.then((chosen) => {
      if (chosen === 'clear') queue.clear();
      return onSubmit?.(...submission);
    });
  };
  const choose = (choice: PausedSubmitChoice) => {
    pausedSubmit?.choice.resolve(choice);
    setPausedSubmit((asked) => asked && { ...asked, open: false });
  };
  return (
    <Composer.Root
      onSubmit={(...submission) => {
        const sent = send(...submission);
        if (!(sent instanceof Promise)) return sent;
        const [, context] = submission;
        // The composer's alert reports its own refused turn, so the chat's sentence goes; the files it uploaded come back as uploads.
        return sent.catch((error: unknown) => {
          if (TurnRefusedError.isInstance(error)) {
            for (const { file, uploadedFile } of error.uploaded) {
              context.uploaded(file, uploadedFile);
            }
            manager.clearError();
          }
          throw error;
        });
      }}
      hasInteracted={hasSubmitted}
      editorAriaLabel={t('composer.editor')}
      submitFailedMessage={t('composer.sendFailed')}
      submitErrorMessage={submitErrorMessage}
      unsupportedFileMessage={(file) => t('composer.unsupportedFile', file)}
      unknownCommandMessage={(command) => t('composer.unknownCommand', command)}
      attachmentLabel={(attachment) => t('composer.attachment', attachment)}
      pastedTextLabel={pastedTextLabel(t)}
      missingAttachmentMessage={(attachment) =>
        t('composer.attachmentMissing', attachment)
      }
      expandedTextLimit={
        maxExpandedTextChars === undefined
          ? undefined
          : {
              maxChars: maxExpandedTextChars,
              message: (counts) => t('composer.promptTooLong', counts),
            }
      }
      fileSizeLimit={
        maxUploadBytes === undefined
          ? undefined
          : {
              maxBytes: maxUploadBytes,
              message: (file) => t('composer.fileTooLarge', file),
            }
      }
      className={cn(
        'bg-background sticky bottom-0 rounded-t-2xl border-0 **:data-[slot=composer-editor]:!min-h-15',
        className,
      )}
      {...props}
    >
      {children}
      <RefusedTurnRestore />
      <AlertDialog
        open={pausedSubmit?.open ?? false}
        onOpenChange={(open) => {
          if (open) return;
          pausedSubmit?.choice.reject(
            new DOMException('The user closed the dialog.', 'AbortError'),
          );
          setPausedSubmit((asked) => asked && { ...asked, open: false });
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('queue.pausedSubmit.title')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('queue.pausedSubmit.body', {
                count: pausedSubmit?.count ?? 0,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant="outline" onClick={() => choose('clear')}>
              {t('queue.pausedSubmit.clear')}
            </Button>
            <Button onClick={() => choose('send')}>
              {t('queue.pausedSubmit.send')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Composer.Root>
  );
}

/**
 * The composer's Stop button. Stop freezes the answer at once; when the server
 * refuses the cancel, the chat keeps showing the turn, and a toast in the
 * host's @zukhruf/shadcn `<Toaster>` says the answer may still run, until the
 * turn ends. A cancel lost at the network shows nothing.
 */
function ChatComposerStop(
  props: Omit<ComponentProps<typeof SubmitButton>, 'variant' | 'onClick'>,
) {
  const { chatId, stop } = useAgent();
  const manager = useChatManager();
  const t = useGenaiMessages();
  return (
    <SubmitButton
      type="button"
      variant="stop"
      onClick={() => {
        stop().catch(async (error: unknown) => {
          if (!APICallError.isInstance(error)) return;
          const id = toast.add({
            id: `chat-composer-stop-failed:${chatId}`,
            type: 'error',
            title: t('composer.stopFailed'),
            timeout: 0,
          });
          await manager.settled();
          toast.close(id);
        });
      }}
      {...props}
    />
  );
}

/** Gives `AgentProvider`'s refused turn back to the composer once. */
function RefusedTurnRestore() {
  const { refusedTurn, takeRefusedTurn } = useAgent();
  const { actions } = useComposer('ChatComposer.Provider');
  // StrictMode runs the effect twice for one refusal.
  const restoredRef = useRef<TurnRefusal | null>(null);
  useEffect(() => {
    if (!refusedTurn || restoredRef.current === refusedTurn) return;
    restoredRef.current = refusedTurn;
    takeRefusedTurn();
    actions.restoreSubmittedDraft(
      {
        persistedPrompt: refusedTurn.persistedPrompt,
        remoteImages: [],
        uploadedFiles: refusedTurn.uploadedFiles,
        pendingPastes: [],
      },
      { error: refusedTurn.error },
    );
  }, [refusedTurn, takeRefusedTurn, actions]);
  return null;
}

/**
 * `Composer.Root`'s `submitErrorMessage` in the catalog's words. A turn the
 * server refused is a `TurnRefusedError`; a refused upload is the AI SDK's
 * `APICallError`. Their server detail never reaches the page.
 */
export function useSubmitErrorMessage(): (error: Error) => string {
  const t = useGenaiMessages();
  return (error) => {
    if (TurnRefusedError.isInstance(error)) {
      return error.cause.statusCode === 429
        ? t('composer.sendRateLimited')
        : t('composer.sendRefused');
    }
    if (!APICallError.isInstance(error)) return t('composer.sendFailed');
    switch (error.statusCode) {
      case 413:
        return t('composer.uploadTooLarge');
      case 415:
        return t('composer.uploadUnsupported');
      default:
        return t('composer.uploadFailed');
    }
  };
}

function ChatComposerRoot({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn(
        'border-border bg-card focus-within:border-primary/80 focus-within:ring-primary/15 relative rounded-2xl border',
        className,
      )}
      {...props}
    />
  );
}

function ChatComposerContent({ className, ...props }: ComposerContentProps) {
  return (
    <Composer.Content
      className={cn('space-y-1 px-3.5 pt-3', className)}
      {...props}
    />
  );
}

function ChatComposerEditor({
  className,
  ...props
}: InstanceWords<ComposerEditorProps, 'placeholder'>) {
  const t = useGenaiMessages();
  return (
    <Composer.Editor
      placeholder={t('composer.placeholder')}
      className={cn(
        '!min-h-15 !rounded-none !border-0 !bg-transparent !shadow-none **:data-[slot=composer-editor]:!p-0',
        className,
      )}
      {...props}
    />
  );
}

function ChatComposerAttachments({
  className,
  ...props
}: InstanceWords<
  Omit<ComposerAttachmentsProps, 'removeLabel' | 'removeIcon'>,
  'aria-label'
>) {
  const t = useGenaiMessages();
  return (
    <Composer.Attachments
      aria-label={t('composer.attachments')}
      removeLabel={(label) => t('composer.removeAttachment', { label })}
      removeIcon={<XIcon aria-hidden className="size-3" />}
      className={cn('pb-1.5', className)}
      {...props}
    />
  );
}

function ChatComposerPopup(
  props: Omit<
    ComposerPopupProps,
    'listboxLabel' | 'noMatchesLabel' | 'argsLabel'
  >,
) {
  const t = useGenaiMessages();
  return (
    <Composer.Popup
      listboxLabel={t('composer.suggestions')}
      noMatchesLabel={t('composer.noMatches')}
      argsLabel={t('composer.takesArgs')}
      {...props}
    />
  );
}

function ChatComposerToolbar({ className, ...props }: ComposerToolbarProps) {
  return (
    <Composer.Toolbar className={cn('p-1.5 pt-0', className)} {...props} />
  );
}

function ChatComposerAttachFiles(
  props: Omit<ComposerAttachFilesProps, 'inputLabel'>,
) {
  const t = useGenaiMessages();
  return (
    <Composer.AttachFiles
      aria-label={t('composer.attachFiles')}
      inputLabel={t('composer.attachInput')}
      render={<ChatActionButton icon={<Paperclip className="size-4" />} />}
      {...props}
    />
  );
}

function ChatComposerCommandButton() {
  const { actions, meta } = useComposer('ChatComposer.CommandButton');
  const t = useGenaiMessages();

  return (
    <ChatActionButton
      data-command-button
      icon={<Plus className="size-4" />}
      aria-label={t('composer.commandMenu')}
      aria-expanded={meta.activePopup?.trigger === '/'}
      onClick={(event) => {
        event.stopPropagation();
        actions.toggleSlashMenu();
      }}
    />
  );
}

function dictationFailure(code: DictationErrorCode, t: GenaiTranslate) {
  switch (code) {
    case 'permission-denied':
      return t('dictation.permissionDenied');
    case 'no-microphone':
      return t('dictation.noMicrophone');
    case 'microphone-in-use':
      return t('dictation.microphoneInUse');
    case 'interrupted':
      return t('dictation.interrupted');
    case 'transcription-failed':
      return t('dictation.transcriptionFailed');
  }
}

function dictationLabel(state: DictationState, t: GenaiTranslate) {
  switch (state.status) {
    case 'unavailable':
      return state.reason === 'blocked'
        ? t('dictation.blocked')
        : t('dictation.unsupported');
    case 'idle':
      return t('dictation.start');
    case 'starting':
      return t('dictation.starting');
    case 'recording':
      return t('dictation.stop');
    case 'finishing':
      return t('dictation.transcribing');
    case 'failed':
      return dictationFailure(state.error.code, t);
  }
}

function dictationIcon(state: DictationState) {
  switch (state.status) {
    case 'recording':
      return <SquareIcon className="size-4 fill-current" />;
    case 'starting':
    case 'finishing':
      return <Loader2Icon className="size-4 animate-spin" />;
    case 'unavailable':
    case 'idle':
    case 'failed':
      return <MicIcon className="size-4" />;
  }
}

function ChatComposerDictate() {
  const { status } = useAgentStatus();
  const { state, shortcut } = useComposerDictation('ChatComposer.Dictate');
  const t = useGenaiMessages();
  const label = dictationLabel(state, t);
  const tooltip =
    shortcut === null || state.status === 'unavailable'
      ? label
      : `${label} (${shortcut})`;
  const active =
    state.status === 'starting' ||
    state.status === 'recording' ||
    state.status === 'finishing';

  return (
    <>
      <Composer.Dictate
        disabled={status === 'streaming' || status === 'submitted'}
        render={
          <ChatActionButton
            icon={dictationIcon(state)}
            aria-label={label}
            title={tooltip}
          />
        }
      />
      {active ? (
        <Composer.CancelDictation
          render={
            <ChatActionButton
              icon={<XIcon className="size-4" />}
              aria-label={t(
                state.status === 'finishing'
                  ? 'dictation.cancelTranscription'
                  : 'dictation.cancel',
              )}
            />
          }
        />
      ) : null}
      {state.status === 'failed' ? (
        <span
          role="status"
          className="text-destructive max-w-48 truncate text-xs"
        >
          {label}
        </span>
      ) : null}
    </>
  );
}

export const ChatComposer = {
  Provider: ChatComposerProvider,
  Root: ChatComposerRoot,
  Popup: ChatComposerPopup,
  Content: ChatComposerContent,
  Attachments: ChatComposerAttachments,
  Editor: ChatComposerEditor,
  Error: Composer.Error,
  Toolbar: ChatComposerToolbar,
  CommandButton: ChatComposerCommandButton,
  AttachFiles: ChatComposerAttachFiles,
  Dictate: ChatComposerDictate,
  Stop: ChatComposerStop,
};
