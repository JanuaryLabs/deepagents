import type { ProviderOptions } from '@ai-sdk/provider-utils';
import { WaitGroup } from '@zukhruf/async';
import { Output, type TelemetryOptions, generateText } from 'ai';
import { z } from 'zod';

import {
  type AgentModel,
  ChatNotFoundError,
  type ContextStore,
} from '@deepagents/context';

import type { ConversationId } from './conversation-id.ts';
import { errors } from './error-scope.ts';

/**
 * The title prompt as context's `role()` fragment rendered it through its
 * XmlRenderer, byte for byte, so the title model sees what it saw before
 * naming moved into the runtime.
 */
const TITLE_INSTRUCTIONS =
  '<role>\n  Generate a short chat title (2-5 words) summarizing the user&apos;s message.\n  \n  Examples:\n  - &quot;what&apos;s the weather in nyc&quot; -&gt; Weather in NYC\n  - &quot;help me write an essay about space&quot; -&gt; Space Essay Help\n  - &quot;hi&quot; -&gt; New Conversation\n  - &quot;debug my python code&quot; -&gt; Python Debugging\n</role>';

const titleSchema = z.object({ title: z.string() });

/** A session's title call failed or answered an empty title, so it stays untitled until its next turn. */
export class SessionTitleWarning extends Error {
  override readonly name = 'SessionTitleWarning';
  static {
    errors.brand(this, 'SessionTitleWarning');
  }
  readonly code = 'DEEPAGENTS_ZUKHRUF_SESSION_TITLE_FAILED';
  readonly detail: string;

  constructor(failure: unknown, chatId: string) {
    super(
      `Titling a session failed, so it stays untitled until its next turn: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.detail = `chat: ${chatId}`;
  }
}

export interface SessionTitleRequest {
  model: AgentModel;
  /** The session's first user message, as `sessionText` gives it. */
  text: string;
  providerOptions: ProviderOptions | undefined;
  telemetry: TelemetryOptions | undefined;
}

/**
 * The title calls a runtime host starts beside its root turns. A call is not
 * part of its turn, so Stop leaves it running; the host's dispose aborts every
 * call and waits for each to settle. The write is conditional under the
 * store's lock, so the first title wins and a rename made meanwhile is kept.
 */
export class SessionTitles implements AsyncDisposable {
  readonly #store: ContextStore;
  readonly #publish: (conversation: ConversationId) => Promise<void>;
  readonly #abort = new AbortController();
  readonly #calls = new WaitGroup();

  constructor(options: {
    store: ContextStore;
    /** Announces the session's new title. Never rejects. */
    publish: (conversation: ConversationId) => Promise<void>;
  }) {
    this.#store = options.store;
    this.#publish = options.publish;
  }

  start(conversation: ConversationId, request: SessionTitleRequest): void {
    void this.#title(conversation, request);
  }

  async #title(
    conversation: ConversationId,
    request: SessionTitleRequest,
  ): Promise<void> {
    using _call = this.#calls.add();
    let title: string;
    try {
      const { output } = await generateText({
        model: request.model,
        instructions: TITLE_INSTRUCTIONS,
        prompt: request.text,
        output: Output.object({ schema: titleSchema }),
        providerOptions: request.providerOptions,
        telemetry: {
          ...request.telemetry,
          functionId: 'zukhruf.session-title',
        },
        abortSignal: this.#abort.signal,
      });
      title = output.title.trim();
      if (!title) throw new Error('the title model answered an empty title');
    } catch (error) {
      // A call the host's dispose aborted did not fail.
      if (!this.#abort.signal.aborted) {
        process.emitWarning(
          new SessionTitleWarning(error, conversation.chatId),
        );
      }
      return;
    }
    let wrote: boolean | undefined;
    try {
      await this.#store.updateChat(conversation.chatId, (chat) => {
        if (chat.title !== undefined) return undefined;
        wrote = true;
        return { title };
      });
    } catch (error) {
      // A session deleted while its title was generated stays deleted.
      if (!(error instanceof ChatNotFoundError)) {
        process.emitWarning(
          new SessionTitleWarning(error, conversation.chatId),
        );
      }
    }
    if (wrote === true) await this.#publish(conversation);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.#abort.abort();
    await this.#calls.wait({ signal: undefined });
  }
}
