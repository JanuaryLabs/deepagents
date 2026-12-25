import {
  APICallError,
  InvalidToolInputError,
  type LanguageModelUsage,
  NoOutputGeneratedError,
  NoSuchToolError,
  StreamProviderError,
  ToolCallRepairError,
  type ToolSet,
  type UIMessage,
  type UIMessageChunk,
  type UIMessageStreamOptions,
  type UIMessageStreamWriter,
  createUIMessageStream,
  isToolUIPart,
} from 'ai';
import type { EmptyObject } from 'type-fest';

import type { AgentSandbox } from '@deepagents/sandbox';

import type { StreamOptions, ToolCallArguments } from './agent.ts';
import type { ContextEngine, ReminderSession } from './engine.ts';
import { isRecord } from './fragments/reminders/index.ts';
import {
  closeCallsNotRun,
  closeUnfinishedCalls,
  withoutProviderItems,
} from './unfinished-step.ts';

type ChatConfig<TOOLS extends ToolSet> = StreamOptions<TOOLS> & {
  /** Native writer for data parts, available before the first model request. */
  onStream?: (writer: UIMessageStreamWriter) => void;
  onError?: (error: unknown) => string;
  messageMetadata?: ChatMessageMetadata;
  finalAssistantMetadata?: (
    message: UIMessage,
  ) =>
    | Record<string, unknown>
    | undefined
    | Promise<Record<string, unknown> | undefined>;
};

/** The part of an agent's stream result that `chat()` consumes. */
export interface ChatStreamResult {
  toUIMessageStream(
    options?: UIMessageStreamOptions<UIMessage>,
  ): ReadableStream<UIMessageChunk>;
  readonly result: {
    /** AI SDK v7 can settle an aborted stream without usage data. */
    readonly usage: PromiseLike<LanguageModelUsage | undefined>;
  };
  /**
   * The reminder session the stream used. `chat()` writes the turn's assistant
   * segments through it; without one, it writes the whole assistant message to
   * the reserved head.
   */
  readonly reminders?: ReminderSession;
}

export interface ChatAgentLike<TOOLS extends ToolSet = EmptyObject> {
  context?: ContextEngine;
  sandbox: AgentSandbox;
  tools?: TOOLS;
  stream(
    ...args: ToolCallArguments<TOOLS, ChatConfig<TOOLS>>
  ): Promise<ChatStreamResult>;
}

export type ChatMessageMetadata =
  UIMessageStreamOptions<UIMessage>['messageMetadata'];

export const defaultChatMessageMetadata: NonNullable<ChatMessageMetadata> = ({
  part,
}) => {
  if (part.type === 'finish-step') {
    return { finishReason: part.finishReason, usage: part.usage };
  }
  if (part.type === 'finish') {
    return { finishReason: part.finishReason, totalUsage: part.totalUsage };
  }
  return undefined;
};

export type ChatOptions<TOOLS extends ToolSet> = NonNullable<
  ToolCallArguments<TOOLS, ChatConfig<TOOLS>>[0]
>;

/**
 * Stream an assistant turn into the conversation context.
 *
 * **Precondition:** the chain head must be an assistant fragment. This is
 * established by calling `context.continue(input)` first — that method
 * appends the input and reserves an empty assistant placeholder whose id
 * becomes the streaming target. `chat()` throws if the precondition is
 * violated (caller forgot `continue()` or used manual `set + save`).
 *
 * The streamed content is written to that placeholder in place
 * (`branch: false`), and on finish usage is tracked via `context.trackUsage`.
 *
 * @example
 * ```ts
 * await context.continue(user('hi'));
 * const stream = await chat(agent);
 * ```
 */
export async function chat<const TOOLS extends ToolSet>(
  agent: ChatAgentLike<TOOLS>,
  ...args: ToolCallArguments<NoInfer<TOOLS>, ChatConfig<NoInfer<TOOLS>>>
) {
  const [options] = args;
  const context = agent.context;
  if (!context) {
    throw new Error(
      'Agent is missing a context. Provide context when creating the agent.',
    );
  }

  const head = await context.headMessage();
  if (head?.name !== 'assistant') {
    throw new Error(
      'chat: expected an assistant message at head. Call context.continue(input) before chat().',
    );
  }
  const initialAssistantMsgId = head.id;
  const uiMessages = await context.getMessages();

  let result: Awaited<ReturnType<typeof agent.stream>> | undefined;
  const writeAssistantSegment = (message: UIMessage) =>
    (result?.reminders ?? context).writeAssistantSegment(message);
  const lastMessage = uiMessages.at(-1);
  // A queue: the model stream can be steps ahead of a slow consumer.
  const stepsFinished: boolean[] = [];
  let stepHoldsError = false;
  // By part index, whether the step of the part finished. A continuation
  // streams into the last message, whose steps are settled.
  const finished =
    lastMessage?.role === 'assistant' ? lastMessage.parts.map(() => true) : [];

  return createUIMessageStream({
    originalMessages: uiMessages,
    generateId: () => initialAssistantMsgId,
    onError: options?.onError ?? formatChatError,
    onStepEnd: async ({ responseMessage }) => {
      // An agent that ignores `messageMetadata` reports no step's end.
      const stepFinished = stepsFinished.shift() ?? true;
      finished.push(
        ...responseMessage.parts.slice(finished.length).map(() => stepFinished),
      );
      await writeAssistantSegment(responseMessage);
    },
    onEnd: async ({ responseMessage, isAborted, isCancelled }) => {
      // A consumer that cancels the stream ends the turn as an abort does.
      const isStopped = isAborted || isCancelled === true;
      const parts = responseMessage.parts.flatMap((part, index) => {
        if (finished.at(index) === true) return [part];
        const kept = withoutProviderItems([part]);
        return isStopped ? kept : closeCallsNotRun(kept, agent.tools ?? {});
      });
      const settled = isStopped
        ? { ...responseMessage, parts: closeUnfinishedCalls(parts) }
        : {
            ...responseMessage,
            // A provider can end at its token limit midway through arguments.
            // That call failed; it is not waiting for client input or approval.
            parts: parts.map((part) => {
              if (!isToolUIPart(part) || part.state !== 'input-streaming')
                return part;
              const failed = {
                ...part,
                state: 'output-error' as const,
                input: part.input,
                errorText: 'Tool input ended before the call was complete.',
              };
              delete failed.rawInput;
              delete failed.inputEncoding;
              return failed;
            }),
          };

      const finalMetadata = await options?.finalAssistantMetadata?.(settled);
      const mergedMetadata = {
        ...(isRecord(settled.metadata) ? settled.metadata : {}),
        ...(finalMetadata ?? {}),
      };
      const message =
        Object.keys(mergedMetadata).length > 0
          ? { ...settled, metadata: mergedMetadata }
          : settled;

      await writeAssistantSegment(message);
      // A consumer's cancel stops the SDK's stream before it reports usage,
      // and the usage promise never settles.
      if (isCancelled) return;
      // A failed model call has no usage: the SDK rejects it with
      // NoOutputGeneratedError, and the error chunk already reported the failure.
      const usage = await Promise.resolve(result?.result.usage).catch(
        (error: unknown) => {
          if (NoOutputGeneratedError.isInstance(error)) return undefined;
          throw error;
        },
      );
      // The provider may never have emitted a finish chunk.
      if (usage !== undefined) {
        await context.trackUsage(usage);
      }
    },
    execute: async ({ writer }) => {
      writer.write({ type: 'start', messageId: initialAssistantMsgId });
      options?.onStream?.(writer);
      result = await agent.stream(...args);
      writer.merge(
        result.toUIMessageStream({
          onError: options?.onError ?? formatChatError,
          // A stored tool error must be the text the model saw, or the history
          // the next turn sends differs from what the model answered.
          redactToolErrors: false,
          sendStart: false,
          sendReasoning: true,
          sendSources: true,
          originalMessages: uiMessages,
          generateMessageId: () => initialAssistantMsgId,
          messageMetadata: ({ part }) => {
            if (part.type === 'error') stepHoldsError = true;
            if (part.type === 'finish-step') {
              // The SDK also ends a step that a dropped connection or a
              // provider error cut, and can start another step after a failed
              // one. OpenAI's error can end as `length`: the part tells it.
              stepsFinished.push(
                !stepHoldsError &&
                  part.finishReason !== 'interrupted' &&
                  part.finishReason !== 'error',
              );
              stepHoldsError = false;
            }
            return (options?.messageMetadata ?? defaultChatMessageMetadata)({
              part,
            });
          },
        }),
      );
    },
  });
}

function formatChatError(error: unknown): string {
  if (NoSuchToolError.isInstance(error)) {
    return 'The model tried to call an unknown tool.';
  }
  if (InvalidToolInputError.isInstance(error)) {
    return 'The model called a tool with invalid arguments.';
  }
  if (ToolCallRepairError.isInstance(error)) {
    return 'The model tried to call a tool with invalid arguments, but it was repaired.';
  }
  if (APICallError.isInstance(error)) {
    console.error('Upstream API call failed:', error);
    return `Upstream API call failed with status ${error.statusCode ?? 'undefined'}: ${error.message}`;
  }
  if (StreamProviderError.isInstance(error)) {
    console.error('Upstream stream failed:', error);
    return error.statusCode === undefined
      ? `Upstream stream failed: ${error.message}`
      : `Upstream stream failed with status ${error.statusCode}: ${error.message}`;
  }
  return Error.isError(error) ? 'An error occurred.' : JSON.stringify(error);
}
