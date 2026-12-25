import type { UseChatHelpers } from '@ai-sdk/react';
import {
  APICallError,
  type ChatOnFinishCallback,
  SerialJobExecutor,
  type UIMessage,
} from 'ai';

import { isRecord } from '@deepagents/context/browser';
import type { ComposerUploadedFile } from '@deepagents/react-input/browser';

import type { TurnAdmission } from './admission-transport.ts';
import { clearPrefill, readPrefill, writePrefill } from './prefill.ts';
import { TurnRefusedError } from './turn-refused-error.ts';
import {
  extractUploads,
  toUploadReceipt,
  toUploadedFile,
} from './upload-receipts.ts';
import type { ZukhrufChatTransport } from './zukhruf-chat-transport.ts';

type UploadFile = ZukhrufChatTransport['uploadFile'];
type Cancel = ZukhrufChatTransport['cancel'];

export interface ChatSubmission {
  prompt: string;
  persistedPrompt: string;
  metadata?: Record<string, unknown>;
  /** Files already uploaded to this chat, such as a refused turn's, in number order, before `files`; sent again by their receipts, not uploaded again. */
  uploadedFiles?: ComposerUploadedFile[];
  /** Image files referenced from `prompt`, in `[Image #N]` order, after `uploadedFiles`. */
  files?: File[];
}

type BoundChat = UseChatHelpers<UIMessage>;

/**
 * A turn the server refused after its submit had settled, a prefill's or a
 * queued follow-up's: its message left the chat, and its words wait for the
 * composer to take them back.
 */
export interface TurnRefusal {
  persistedPrompt: string;
  /** The files the refused message had uploaded, from its `metadata.uploads`. */
  uploadedFiles: ComposerUploadedFile[];
  error: TurnRefusedError;
}

export interface ChatManagerOptions {
  chat: BoundChat;
  uploadFile: UploadFile;
  cancel: Cancel;
  onResetChat: (chatId: string) => void;
  /**
   * Hears whether an interrupt holds the queue, mirroring the AI SDK's private
   * `isQueuePaused` for that cause: Stop, or a turn that ends interrupted or
   * aborted, holds it until a send, a resume or a clear. The SDK also holds it
   * after an error, which this does not mirror. Delete once the AI SDK exposes
   * the hold (docs/aisdk-parity.md G3).
   */
  onQueueInterrupted: (interrupted: boolean) => void;
  /**
   * Hears whether the submissions runner holds a job: a Stop whose cancel the
   * server has not answered, or a submit, prefill or resume not yet handed to
   * the chat. The chat runs meanwhile, though the AI SDK's status may read
   * `ready`; the AI SDK keeps the same fact private (`isRequestInProgress`,
   * `activeStopCount`; docs/aisdk-parity.md G4).
   */
  onRunningWork: (busy: boolean) => void;
  /** Hears a refused turn no submit is waiting on; the chat error stays until it is taken. */
  onTurnRefused: (refusal: TurnRefusal) => void;
}

/**
 * The prompt as the user typed it (`/prompts:recent from today`, a collapsed
 * paste), which `submit` sends in the message's metadata beside the expanded
 * prompt the model reads. Label a queued message with it.
 */
export function persistedPromptOf(message: UIMessage): string {
  const persistedPrompt = isRecord(message.metadata)
    ? message.metadata.persistedPrompt
    : undefined;
  if (typeof persistedPrompt !== 'string') {
    throw new Error(
      `Message ${message.id} has no persistedPrompt: send it with useAgent().submit.`,
    );
  }
  return persistedPrompt;
}

export class ChatManager {
  private chat: BoundChat;
  private readonly uploadFile: UploadFile;
  private readonly cancel: Cancel;
  /**
   * Runs submissions and stops one at a time, in order, so a text-only message
   * never overtakes an image that is uploading, and a question asked after
   * Stop is sent once the server has answered the cancel. The chat reads as
   * running while it holds a job; jobs go through `run`, which reports that.
   */
  private readonly submissions = new SerialJobExecutor();
  /** The jobs `run` gave the runner that have not ended, the running one included. */
  private jobs = 0;
  private readonly onRunningWork: (busy: boolean) => void;
  /** Only the latest Stop resumes a refused turn, and `settled` waits for it. */
  private stopsPressed = 0;
  /** One per submission not yet handed to the chat: Stop aborts each, so none of them is sent. */
  private readonly unsent = new Set<AbortController>();
  private readonly onQueueInterrupted: (interrupted: boolean) => void;
  private readonly onTurnRefused: (refusal: TurnRefusal) => void;
  /** One per submit waiting to hear whether the server takes its turn, by message id, with the files it uploaded. */
  private readonly admissions = new Map<
    string,
    {
      resolve: () => void;
      reject: (error: TurnRefusedError) => void;
      uploaded: TurnRefusedError['uploaded'];
    }
  >();
  /** Refusals heard from the transport, settled once the chat has finished the request. */
  private readonly refusals = new Map<string, TurnRefusedError>();
  /** How many `clearStoredDrafts()` calls this manager has heard. */
  private draftClears = 0;
  /** The clear count each turn's submission started at, by message id, until the server answers its POST. */
  private readonly draftClearsAtSubmit = new Map<string, number>();
  private onResetChat: (chatId: string) => void;

  constructor(options: ChatManagerOptions) {
    this.chat = options.chat;
    this.uploadFile = options.uploadFile;
    this.cancel = options.cancel;
    this.onResetChat = options.onResetChat;
    this.onQueueInterrupted = options.onQueueInterrupted;
    this.onRunningWork = options.onRunningWork;
    this.onTurnRefused = options.onTurnRefused;
  }

  bind(chat: BoundChat): void {
    this.chat = chat;
  }

  /** Replaces the host's reset handler; the next `resetChat` calls this one. */
  bindResetChat(onResetChat: (chatId: string) => void): void {
    this.onResetChat = onResetChat;
  }

  /** Gives the runner a job, and reports it busy from now until its last job ends. */
  private run(job: () => Promise<void>): Promise<void> {
    if (this.jobs++ === 0) this.onRunningWork(true);
    return this.submissions.run(job).finally(() => {
      if (--this.jobs === 0) this.onRunningWork(false);
    });
  }

  /** The chat's `onFinish`: a turn that ends interrupted or aborted holds the queue, as the AI SDK does. */
  finished: ChatOnFinishCallback<UIMessage> = ({
    isAbort,
    finishReason,
    messages,
  }) => {
    if (isAbort || finishReason === 'interrupted') {
      this.onQueueInterrupted(true);
    }
    for (const [id, error] of this.refusals) {
      this.refusals.delete(id);
      this.settleRefusal(id, error, messages);
    }
  };

  /** The admission transport's report on a user message's turn. */
  admit = (admission: TurnAdmission): void => {
    if (admission.outcome === 'refused') {
      this.refusals.set(admission.messageId, admission.error);
      return;
    }
    this.draftClearsAtSubmit.delete(admission.messageId);
    this.admissions.get(admission.messageId)?.resolve();
  };

  /**
   * Hears `clearStoredDrafts()`. Nothing the previous user typed is sent
   * after it, as the Codex desktop app drops queued follow-ups when the
   * account changes: an unsent submission is aborted, its upload included,
   * the queue is emptied, and a prefill not yet sent stays unsent. A refused
   * turn whose submission started before it gives nothing back to the host.
   * A turn already streaming goes on.
   */
  draftsCleared(): void {
    this.draftClears += 1;
    for (const submitted of this.unsent) submitted.abort();
    for (const { id } of this.chat.experimental_queuedMessages) {
      this.draftClearsAtSubmit.delete(id);
    }
    this.clearQueue();
  }

  /**
   * Runs after the chat has set its error: a refused turn leaves the chat, a
   * refused prefill is not sent again, and the refusal goes to the submit
   * waiting on it or, when none is, to the host. The chat error keeps the
   * refusal's sentence until a composer takes the refusal back.
   */
  private settleRefusal(
    id: string,
    error: TurnRefusedError,
    messages: UIMessage[],
  ): void {
    const refused = messages.find((message) => message.id === id);
    const draftClearsAtSubmit = this.draftClearsAtSubmit.get(id);
    this.draftClearsAtSubmit.delete(id);
    this.chat.setMessages((current) =>
      current.filter((message) => message.id !== id),
    );
    if (readPrefill()?.messageId === id) clearPrefill();
    const waiting = this.admissions.get(id);
    if (waiting) {
      waiting.reject(
        new TurnRefusedError(error.cause, {
          withdrawn: error.withdrawn,
          uploaded: waiting.uploaded,
        }),
      );
      return;
    }
    if (
      draftClearsAtSubmit !== undefined &&
      draftClearsAtSubmit < this.draftClears
    ) {
      this.chat.clearError();
      return;
    }
    if (refused) {
      this.onTurnRefused({
        persistedPrompt: persistedPromptOf(refused),
        uploadedFiles: extractUploads(refused).map(toUploadedFile),
        error,
      });
    }
  }

  /** Sends the first queued message, which releases the queue's hold; the rest follow it in order. */
  resumeQueue(): Promise<void> {
    return this.run(async () => {
      const first = this.chat.experimental_queuedMessages.at(0);
      this.onQueueInterrupted(false);
      if (first) void this.chat.experimental_sendQueuedMessageNow(first.id);
    });
  }

  removeQueuedMessage(id: string): void {
    this.chat.experimental_removeQueuedMessage(id);
  }

  clearQueue(): void {
    for (const { id } of this.chat.experimental_queuedMessages) {
      this.chat.experimental_removeQueuedMessage(id);
    }
    this.onQueueInterrupted(false);
  }

  /**
   * Sends the chat's pending prefill once the provider has mounted, and
   * returns the effect's cleanup. React's development StrictMode unmounts
   * right after the first mount, and useChat stops the chat then, which would
   * abort a send already started; the cleanup cancels the deferred send, so
   * the remount sends it once.
   */
  initialize(chatId: string): () => void {
    const unmounted = new AbortController();
    queueMicrotask(() => {
      if (!unmounted.signal.aborted) this.consumePrefill(chatId);
    });
    return () => unmounted.abort();
  }

  /**
   * Resolves once the server accepts the turn, once the message is queued,
   * or when the turn's outcome is unknown, such as a POST lost at the network
   * or a 5xx, which keeps the message for Try again. Rejects with
   * `TurnRefusedError` when the server refuses the turn: the message leaves
   * the chat, whose error shows the refusal until a composer takes it back,
   * as `ChatComposer` does with its own send's. Rejects,
   * sending nothing, when a file cannot be prepared or uploaded. A Stop or a
   * `clearStoredDrafts()` before it is handed to the chat, while it waits
   * behind another submission or while its files upload, aborts it, and it
   * rejects with an `AbortError`, sending nothing.
   */
  async submit(submission: ChatSubmission): Promise<void> {
    this.chat.clearError();
    const { files = [], uploadedFiles = [], ...message } = submission;
    const chatId = this.chat.id;
    const id = crypto.randomUUID();
    const draftClears = this.draftClears;
    const submitted = new AbortController();
    const admission: PromiseWithResolvers<void> = Promise.withResolvers();
    const handed = Promise.withResolvers<{ sent: Promise<void> }>();
    this.unsent.add(submitted);
    // The admission is awaited outside the job, so a later submission does not wait for this POST's answer.
    await this.run(async () => {
      try {
        const stored = await Promise.all(
          files.map(async (file) => ({
            file,
            receipt: await this.uploadFile(chatId, file, {
              signal: submitted.signal,
            }),
          })),
        );
        const uploads = [
          ...uploadedFiles.map(toUploadReceipt),
          ...stored.map(({ receipt }) => receipt),
        ];
        submitted.signal.throwIfAborted();
        this.assertCurrentChat(chatId);
        this.draftClearsAtSubmit.set(id, draftClears);
        this.admissions.set(id, {
          ...admission,
          uploaded: stored.map(({ file, receipt }) => ({
            file,
            uploadedFile: toUploadedFile(receipt),
          })),
        });
        handed.resolve({
          sent: this.send(
            uploads.length > 0
              ? { ...message, id, metadata: { ...message.metadata, uploads } }
              : { ...message, id },
          ),
        });
      } finally {
        this.unsent.delete(submitted);
      }
    });
    try {
      // A queued message's send settles at once; the server's answer comes when its turn does.
      const { sent } = await handed.promise;
      await Promise.race([admission.promise, sent]);
    } finally {
      this.admissions.delete(id);
    }
  }

  private assertCurrentChat(chatId: string): void {
    if (this.chat.id !== chatId) {
      throw new Error('The chat changed before the submission was sent.');
    }
  }

  /** While a response is in flight the chat queues the message, and sends it once that response finishes. */
  private send({
    id,
    prompt,
    persistedPrompt,
    metadata,
  }: Omit<ChatSubmission, 'files' | 'uploadedFiles'> & {
    id: string;
  }): Promise<void> {
    this.onQueueInterrupted(false);
    return this.chat.sendMessage({
      id,
      role: 'user',
      parts: [{ type: 'text', text: prompt }],
      metadata: { ...metadata, persistedPrompt },
    });
  }

  clearError(): void {
    this.chat.clearError();
  }

  clearChat(): void {
    this.clearQueue();
    this.chat.setMessages([]);
  }

  setChat(messages: UIMessage[]): void {
    this.chat.setMessages(messages);
  }

  /**
   * Stops the answer's stream and asks the server to cancel the turn, both at
   * once, also while an earlier refused Stop's turn still streams; resolves
   * once the server answers. Rejects when the cancel fails: the turn may
   * still run. When the server refuses the cancel, the chat resumes the turn's
   * stream, so the answer keeps arriving, and later submissions wait for that
   * turn to end. A submission not yet handed to the chat is not sent: it is
   * aborted, its uploads too. Messages already queued stay, held until
   * Resume or the next send. A prefill still pending is cleared: the user
   * chose not to send it. The chat reads as running until the server answers,
   * or until the turn a refused cancel resumed ends.
   */
  stop(): Promise<void> {
    const prefill = readPrefill();
    if (
      prefill &&
      this.chat.messages.some((message) => message.id === prefill.messageId)
    ) {
      clearPrefill();
    }
    for (const submitted of this.unsent) submitted.abort();
    this.onQueueInterrupted(true);
    const press = ++this.stopsPressed;
    const outcome = Promise.allSettled([
      this.chat.stop(),
      this.cancel(this.chat.id),
    ]);
    const cancelled: PromiseWithResolvers<void> = Promise.withResolvers();
    void this.run(async () => {
      const [stopped, cancel] = await outcome;
      if (stopped.status === 'rejected') {
        cancelled.reject(stopped.reason);
        return;
      }
      if (cancel.status === 'fulfilled') {
        cancelled.resolve();
        return;
      }
      cancelled.reject(cancel.reason);
      if (
        APICallError.isInstance(cancel.reason) &&
        this.stopsPressed === press
      ) {
        await this.chat.resumeStream();
      }
    });
    return cancelled.promise;
  }

  /**
   * Resolves once every stop and submission asked so far has run, the turn a
   * refused cancel resumed included, and so has every Stop pressed meanwhile.
   * Its own empty job is no work, so the chat does not read as running for it.
   */
  async settled(): Promise<void> {
    let stopsPressed: number;
    do {
      stopsPressed = this.stopsPressed;
      await this.submissions.run(async () => {});
    } while (stopsPressed !== this.stopsPressed);
  }

  resetChat(
    submission?: Pick<ChatSubmission, 'prompt' | 'persistedPrompt'>,
  ): void {
    const nextChatId = crypto.randomUUID();
    if (submission) {
      writePrefill({ ...submission, targetChatId: nextChatId });
    }
    this.onResetChat(nextChatId);
  }

  /**
   * Sends the chat's pending prefill under its own message id, with its
   * metadata and its uploads' receipts in `metadata.uploads` as `submit`
   * sends them. The transport AgentProvider wraps clears it once a turn
   * holding that message is accepted, and the manager once the server
   * refuses it; a send whose outcome is unknown leaves it, receipts
   * included, for the chat's next mount, and no file is uploaded again.
   */
  consumePrefill(chatId: string): void {
    const prefill = readPrefill();
    if (prefill?.targetChatId !== chatId) return;
    const currentChatId = this.chat.id;
    const { messageId, prompt, persistedPrompt, uploads, metadata } = prefill;
    const draftClears = this.draftClears;
    void this.run(async () => {
      this.assertCurrentChat(currentChatId);
      if (draftClears < this.draftClears) return;
      this.draftClearsAtSubmit.set(messageId, draftClears);
      void this.send({
        id: messageId,
        prompt,
        persistedPrompt,
        metadata: uploads.length > 0 ? { ...metadata, uploads } : metadata,
      });
    });
  }

  getTriggeringUserMessage(toolCallId: string): UIMessage | null {
    const { messages } = this.chat;
    const idx = messages.findIndex(
      (msg) =>
        msg.role === 'assistant' &&
        msg.parts.some((p) => 'toolCallId' in p && p.toolCallId === toolCallId),
    );
    if (idx <= 0) return null;
    const userMsg = messages.at(idx - 1);
    return userMsg?.role === 'user' ? userMsg : null;
  }

  getLastUserMessageId(): string | null {
    const { messages } = this.chat;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') return messages[i].id;
    }
    return null;
  }

  getLastAssistantMessage(): UIMessage | null {
    const { messages } = this.chat;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'assistant') return messages[i];
    }
    return null;
  }

  /** Whether the bound chat has messages: the conversation has started. */
  get hasSubmitted(): boolean {
    return this.chat.messages.length > 0;
  }
}
