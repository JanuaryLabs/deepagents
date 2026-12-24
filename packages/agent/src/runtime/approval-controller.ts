import {
  type DynamicToolUIPart,
  type ToolUIPart,
  type UIMessage,
  getToolName,
  isToolUIPart,
} from 'ai';

import {
  ContextEngine,
  type ContextStore,
  assistant,
} from '@deepagents/context';
import {
  type ConversationId,
  hasUnansweredApprovals,
  isPausedHead,
} from '@deepagents/sessions';
import { AgentThreadLimitError } from '@deepagents/team';

import type { AgentResidency } from '../control-plane/agent-residency.ts';
import type { TurnQueue, TurnRef } from '../queue/turn-queue.ts';
import type { ZukhrufToolSet } from '../tool.ts';

export interface ApprovalControllerOptions {
  store: ContextStore;
  queue: TurnQueue;
  residency: AgentResidency;
}

type ApprovalToolPart = DynamicToolUIPart | ToolUIPart;

/** The answer a stored part records. A part without one is neither denied nor approved. */
function recordedAnswer(
  part: ApprovalToolPart,
): 'approved' | 'denied' | 'missing' {
  switch (part.approval?.approved) {
    case true:
      return 'approved';
    case false:
      return 'denied';
    case undefined:
      return 'missing';
  }
}

/** Durable approval-response and continuation state machine. */
export class ApprovalController {
  readonly #store: ContextStore;
  readonly #queue: TurnQueue;
  readonly #residency: AgentResidency;

  constructor(options: ApprovalControllerOptions) {
    this.#store = options.store;
    this.#queue = options.queue;
    this.#residency = options.residency;
  }

  isPaused(message: UIMessage | undefined): boolean {
    return isPausedHead(message);
  }

  async settleFailedApprovals(
    conversation: ConversationId,
    streamId: string,
    error: string,
  ): Promise<void> {
    const engine = this.#engineFor(conversation);
    const head = (await engine.getMessages()).at(-1);
    if (head?.role !== 'assistant' || head.id !== streamId) return;
    const hasResponded = head.parts.some(
      (part) => isToolUIPart(part) && part.state === 'approval-responded',
    );
    if (!hasResponded) return;

    const updated: UIMessage = {
      ...head,
      parts: head.parts.map((part) => {
        if (!isToolUIPart(part) || part.state !== 'approval-responded') {
          return part;
        }
        if (recordedAnswer(part) === 'denied') {
          const denied: ApprovalToolPart = {
            ...part,
            state: 'output-denied',
            approval: { ...part.approval, approved: false },
          };
          return denied;
        }
        const failed: ApprovalToolPart = {
          ...part,
          state: 'output-error',
          errorText: error,
          approval: { ...part.approval, approved: true },
        };
        return failed;
      }),
    };
    await engine.continue(assistant(updated));
  }

  async reconcileTerminalContinuation(
    conversation: ConversationId,
    streamId: string,
    status: 'completed' | 'failed' | 'cancelled',
    error?: string | null,
  ): Promise<void> {
    // A completed continuation ran the SDK, which settled each denied part
    // to output-denied itself.
    if (status !== 'completed') {
      await this.settleFailedApprovals(
        conversation,
        streamId,
        error ?? `approval continuation ${status}`,
      );
    }
    await this.#queue.resumeParked(conversation.chatId);
  }

  /**
   * Settles a recovery that will never run: its job was lost or withdrawn
   * while the head still records the approval answer it was to act on. A
   * head without a recorded answer, as a lost or cancelled continuation
   * leaves, keeps waiting for the answer instead.
   */
  async reconcileUnrunRecovery(
    conversation: ConversationId,
    streamId: string,
    status: 'failed' | 'cancelled',
    error?: string,
  ): Promise<void> {
    const head = (await this.#engineFor(conversation).getMessages()).at(-1);
    if (
      head?.role !== 'assistant' ||
      head.id !== streamId ||
      !head.parts.some(
        (part) => isToolUIPart(part) && part.state === 'approval-responded',
      )
    ) {
      return;
    }
    await this.reconcileTerminalContinuation(
      conversation,
      streamId,
      status,
      error,
    );
  }

  async retryIdempotentContinuation(
    conversation: ConversationId,
    streamId: string,
    tools: ZukhrufToolSet,
  ): Promise<boolean> {
    const head = (await this.#engineFor(conversation).getMessages()).at(-1);
    if (head?.role !== 'assistant' || head.id !== streamId) return false;
    const approved = head.parts.filter(
      (part): part is ApprovalToolPart =>
        isToolUIPart(part) &&
        part.state === 'approval-responded' &&
        recordedAnswer(part) === 'approved',
    );
    // The stored part may name a tool the agent no longer declares.
    const registered: Partial<ZukhrufToolSet> = tools;
    const retryable =
      approved.length > 0 &&
      approved.every((part) => {
        const tool = registered[getToolName(part)];
        return (
          tool?.recovery === 'idempotent' && typeof tool.execute === 'function'
        );
      });
    if (!retryable) return false;

    await this.#pushRecovery({
      kind: 'recovery',
      streamId,
      chatId: conversation.chatId,
      userId: conversation.userId,
      mode: 'idempotent',
    });
    return true;
  }

  async recoverUnstartedContinuation(
    turn: TurnRef,
    streamId: string,
  ): Promise<boolean> {
    const head = (await this.#engineFor(turn).getMessages()).at(-1);
    if (
      head?.role !== 'assistant' ||
      head.id !== streamId ||
      hasUnansweredApprovals(head) ||
      !head.parts.some(
        (part) => isToolUIPart(part) && part.state === 'approval-responded',
      )
    ) {
      return false;
    }

    await this.#pushRecovery({
      kind: 'recovery',
      streamId,
      chatId: turn.chatId,
      userId: turn.userId,
      mode: 'handoff',
    });
    return true;
  }

  /**
   * A head with a responded approval has not settled, so its conversation is
   * resident and holds its own slot: the recovery is admitted at the limit.
   * The push queues the terminal stream it re-executes, as every admission
   * queues its turn's stream with its job, so a recovery whose job is lost
   * is a queued stream the lost-turn sweep fails.
   */
  #pushRecovery(turn: TurnRef & { kind: 'recovery' }): Promise<void> {
    return this.#residency.admit(turn, async (admission) => {
      if (!(await admission.admits(turn))) throw new AgentThreadLimitError();
      await admission.streams.reopenStream(turn.streamId);
      await admission.queue.push(turn);
    });
  }

  #engineFor({ chatId, userId }: ConversationId): ContextEngine {
    return new ContextEngine({ store: this.#store, chatId, userId });
  }
}
