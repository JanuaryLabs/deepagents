import { type UIMessage, isTextUIPart } from 'ai';

import {
  ContextEngine,
  type ContextStore,
  type StreamManager,
  type StreamStatus,
} from '@deepagents/context';
import type {
  AgentDirectory,
  AgentThread,
  ConversationId,
} from '@deepagents/sessions';
import type { ListedAgent, ListedAgentStatus } from '@deepagents/team';
import {
  InterAgentCommunicationTypes,
  MessageDeliveryModes,
  createInterAgentCommunication,
} from '@deepagents/team';

import type { MailboxCoordinator } from '../mailbox/coordinator.ts';
import type { TurnQueue, TurnRef } from '../queue/turn-queue.ts';
import type { ApprovalController } from '../runtime/approval-controller.ts';

export interface AgentStatusProjectorOptions {
  store: ContextStore;
  streams: StreamManager;
  queue: TurnQueue;
  mailbox: MailboxCoordinator;
  directory: AgentDirectory;
  approvals: ApprovalController;
}

/** The recorded error, or `missing` when the stream recorded none or an empty one. */
function recordedError(
  error: string | null | undefined,
  missing: string,
): string {
  return error === undefined || error === null || error === ''
    ? missing
    : error;
}

/** Projects durable execution state into agent-facing status and terminal mail. */
export class AgentStatusProjector {
  readonly #store: ContextStore;
  readonly #streams: StreamManager;
  readonly #queue: TurnQueue;
  readonly #mailbox: MailboxCoordinator;
  readonly #directory: AgentDirectory;
  readonly #approvals: ApprovalController;

  constructor(options: AgentStatusProjectorOptions) {
    this.#store = options.store;
    this.#streams = options.streams;
    this.#queue = options.queue;
    this.#mailbox = options.mailbox;
    this.#directory = options.directory;
    this.#approvals = options.approvals;
  }

  async projectListedAgent(
    caller: ConversationId,
    thread: AgentThread,
  ): Promise<ListedAgent> {
    const messages = await this.#messages(thread);
    const head = messages.at(-1);
    const streamId =
      thread.lastTurnId ?? (head?.role === 'assistant' ? head.id : undefined);
    const stream =
      streamId !== undefined && streamId !== ''
        ? await this.#streams.store.getStream(streamId)
        : undefined;
    const scheduledTurn = await this.#queue.getCurrentTurn(thread.conversation);
    const scheduledStream = scheduledTurn
      ? await this.#streams.store.getStream(scheduledTurn.streamId)
      : undefined;
    let status = AgentStatusProjector.#listedStatus(
      stream?.status,
      stream?.error,
      head,
    );
    if (stream?.status === 'completed' && this.#approvals.isPaused(head)) {
      status = 'running';
    }
    if (
      thread.conversation.chatId === caller.chatId ||
      (thread.lastTurnId !== undefined &&
        scheduledTurn?.streamId !== thread.lastTurnId &&
        (scheduledStream?.status === 'queued' ||
          scheduledStream?.status === 'running'))
    ) {
      status = 'running';
    }

    return {
      agent_name: thread.path.toString(),
      agent_status: status,
    };
  }

  async projectTerminal(
    turn: Pick<TurnRef, 'streamId'>,
    thread: AgentThread,
  ): Promise<
    | {
        finishedAt: number | null;
        status: 'completed' | 'failed' | 'cancelled';
      }
    | undefined
  > {
    if (thread.parentChatId === null) return;
    const stream = await this.#streams.store.getStream(turn.streamId);
    if (
      !stream ||
      (stream.status !== 'completed' &&
        stream.status !== 'failed' &&
        stream.status !== 'cancelled')
    ) {
      return;
    }
    // Codex never forwards an interrupted child to its parent: `is_final` is
    // false for `AgentStatus::Interrupted` (core/src/agent/status.rs).
    if (stream.status === 'cancelled') {
      return { finishedAt: stream.finishedAt, status: stream.status };
    }

    const message = (await this.#messages(thread)).find(
      (candidate) =>
        candidate.role === 'assistant' && candidate.id === turn.streamId,
    );
    if (stream.status === 'completed' && this.#approvals.isPaused(message)) {
      return;
    }
    const text =
      message?.role === 'assistant'
        ? AgentStatusProjector.#messageText(message)
        : '';
    let content = text || 'Agent completed without a text response.';
    if (stream.status === 'failed') {
      content = `Agent failed: ${recordedError(stream.error, 'unknown error')}`;
    }
    const parent = await this.#directory.load({
      chatId: thread.parentChatId,
      userId: thread.conversation.userId,
    });

    await this.#mailbox.deliver(
      createInterAgentCommunication({
        id: `zukhruf:child-terminal:${turn.streamId}`,
        type: InterAgentCommunicationTypes.FinalAnswer,
        author: thread.conversation,
        recipient: {
          chatId: thread.parentChatId,
          userId: thread.conversation.userId,
        },
        content,
        metadata: {
          authorPath: thread.path.toString(),
          recipientPath: parent?.path.toString() ?? thread.parentChatId,
          streamId: turn.streamId,
          status: stream.status,
        },
      }),
      MessageDeliveryModes.QueueOnly,
    );
    return { finishedAt: stream.finishedAt, status: stream.status };
  }

  async #messages(thread: AgentThread): Promise<UIMessage[]> {
    const engine = new ContextEngine({
      store: this.#store,
      chatId: thread.conversation.chatId,
      userId: thread.conversation.userId,
    });
    return engine.getMessages();
  }

  static #listedStatus(
    status: StreamStatus | undefined,
    error: string | null | undefined,
    head: UIMessage | undefined,
  ): ListedAgentStatus {
    switch (status) {
      case 'running':
        return 'running';
      case 'completed':
        return {
          completed:
            head?.role === 'assistant'
              ? AgentStatusProjector.#messageText(head) || null
              : null,
        };
      case 'failed':
        return {
          errored: recordedError(error, 'Agent turn failed.'),
        };
      case 'cancelled':
        return 'interrupted';
      case 'queued':
      case undefined:
        return 'pending_init';
    }
  }

  static #messageText(message: UIMessage): string {
    return message.parts
      .filter(isTextUIPart)
      .map((part) => part.text)
      .join('\n')
      .trim();
  }
}
