import { type ToolUIPart, type UIMessage, isToolUIPart } from 'ai';
import type { SessionStreamEvent } from 'eve/client';
import { z } from 'zod';

import type { ContextStore } from '@deepagents/context';
import {
  AgentThread,
  AgentTurnId,
  type ConversationId,
  sessionPreview,
} from '@deepagents/sessions';

const uiMessage = z.custom<UIMessage>();

type Event<Type extends SessionStreamEvent['type']> = Extract<
  SessionStreamEvent,
  { type: Type }
>;

/** The turn id the chain stores an eve turn's messages under, so sessions' `projectSession` groups them. */
export function agentTurnId(
  conversation: ConversationId,
  sessionId: string,
  turnId: string,
): string {
  return AgentTurnId.fromRequest(
    conversation,
    turnRequestId(sessionId, turnId),
  ).toString();
}

/** The id of the user message an eve turn's first consumed delivery is stored under. */
export function turnRequestId(sessionId: string, turnId: string): string {
  return `${sessionId}:${turnId}`;
}

/**
 * Puts `uploads` on the user message a consumed delivery is stored under,
 * for a line that was projected before the delivery's uploads were recorded.
 */
export async function attachUploads(
  store: ContextStore<'postgres'>,
  sessionId: string,
  consumed: { readonly turnId: string; readonly deliveryId: string },
  uploads: unknown,
): Promise<void> {
  const first = turnRequestId(sessionId, consumed.turnId);
  const stored =
    (await store.getMessage(joinedRequestId(first, consumed.deliveryId))) ??
    (await store.getMessage(first));
  if (stored === undefined) return;
  await store.addMessage({
    ...stored,
    data: { ...uiMessage.parse(stored.data), metadata: { uploads } },
  });
}

/** The id of the user message a delivery that joined a turn is stored under, after the turn's first. */
function joinedRequestId(first: string, deliveryId: string): string {
  return `${first}:${deliveryId}`;
}

/** What a session's chat holds of one tree member, as sessions' `AgentThread`. */
export interface ThreadPlace {
  readonly conversation: ConversationId;
  /** Absent for a root. */
  readonly parent?: { readonly chatId: string; readonly name: string };
}

/** The `metadata.uploads` the channel admitted a delivery with; `undefined` for a delivery sent without them. */
export type AdmittedUploads = (deliveryId: string) => Promise<unknown>;

/**
 * One line of a session folded into its chat, inside the line's transaction:
 * each user delivery a user message, with the `metadata.uploads` it was
 * admitted with, each turn one assistant message with its text, reasoning and
 * tool parts. Writes happen at `flush`.
 */
export class LineProjection {
  readonly #store: ContextStore<'postgres'>;
  readonly #conversation: ConversationId;
  readonly #sessionId: string;
  readonly #uploads: AdmittedUploads;
  readonly #dirty = new Map<string, UIMessage>();
  readonly #created: string[] = [];

  constructor(
    store: ContextStore<'postgres'>,
    conversation: ConversationId,
    sessionId: string,
    uploads: AdmittedUploads,
  ) {
    this.#store = store;
    this.#conversation = conversation;
    this.#sessionId = sessionId;
    this.#uploads = uploads;
  }

  async apply(event: SessionStreamEvent): Promise<void> {
    switch (event.type) {
      case 'delivery.consumed':
        return this.#consumed(event);
      case 'content.completed':
        return this.#content(event);
      case 'call.requested':
        return this.#requested(event);
      case 'call.settled':
        return this.#settled(event);
      case 'interaction.opened':
        return this.#opened(event);
      case 'interaction.settled':
        return this.#answered(event);
      default:
        return;
    }
  }

  /** Writes the messages the line changed; a new one goes on the branch head. Gives the chain's head. */
  async flush(): Promise<UIMessage | undefined> {
    const chatId = this.#conversation.chatId;
    const branch = await this.#store.getActiveBranch(chatId);
    if (branch === undefined) throw new Error(`chat ${chatId} has no branch`);
    let head = branch.headMessageId;
    for (const [id, message] of this.#dirty) {
      const created = this.#created.includes(id);
      await this.#store.addMessage({
        id,
        chatId,
        parentId: created ? head : null,
        name: message.role,
        type: 'message',
        data: message,
        createdAt: Date.now(),
      });
      if (!created) continue;
      if (!(await this.#store.updateBranchHead(branch.id, id, head))) {
        throw new Error(`the head of chat ${chatId} moved under the mirror`);
      }
      head = id;
    }
    if (head === null) return undefined;
    return this.#message(head);
  }

  async #consumed(event: Event<'delivery.consumed'>): Promise<void> {
    const parts = event.data.parts.flatMap((part): UIMessage['parts'] => {
      if (part.kind === 'text') return [{ type: 'text', text: part.text }];
      if (part.url === undefined) return [];
      return [
        {
          type: 'file',
          mediaType: part.mediaType,
          url: part.url,
          ...(part.filename === undefined ? {} : { filename: part.filename }),
        },
      ];
    });
    if (parts.length === 0) return;
    const first = turnRequestId(this.#sessionId, event.data.turnId);
    const id = (await this.#has(first))
      ? joinedRequestId(first, event.data.deliveryId)
      : first;
    const uploads = await this.#uploads(event.data.deliveryId);
    const message: UIMessage = {
      id,
      role: 'user',
      parts,
      ...(uploads === undefined ? {} : { metadata: { uploads } }),
    };
    this.#create(message);
    await this.#preview(message);
  }

  async #content(event: Event<'content.completed'>): Promise<void> {
    const { kind, value } = event.data;
    const turnId = event.scope?.turnId;
    if (turnId === undefined || typeof value !== 'string') return;
    if (kind !== 'text' && kind !== 'reasoning') return;
    const message = await this.#assistant(turnId);
    message.parts.push(
      kind === 'text'
        ? { type: 'text', text: value }
        : { type: 'reasoning', text: value },
    );
  }

  async #requested(event: Event<'call.requested'>): Promise<void> {
    const { capability, callId, input } = event.data;
    const turnId = event.scope?.turnId;
    if (turnId === undefined || capability.kind === 'control') return;
    const message = await this.#assistant(turnId);
    message.parts.push({
      type: `tool-${capability.name}`,
      toolCallId: callId,
      state: 'input-available',
      input,
    });
  }

  async #opened(event: Event<'interaction.opened'>): Promise<void> {
    const { subject, request, interactionId } = event.data;
    if (request.kind !== 'approval' || !('callId' in subject)) return;
    await this.#update(event.scope?.turnId, subject.callId, (part) => ({
      type: part.type,
      toolCallId: part.toolCallId,
      state: 'approval-requested',
      input: part.input,
      approval: { id: interactionId },
    }));
  }

  async #answered(event: Event<'interaction.settled'>): Promise<void> {
    const { interactionId, outcome } = event.data;
    if (outcome !== 'accepted' && outcome !== 'declined') return;
    await this.#update(event.scope?.turnId, undefined, (part) =>
      part.state === 'approval-requested' && part.approval.id === interactionId
        ? {
            type: part.type,
            toolCallId: part.toolCallId,
            state: 'approval-responded',
            input: part.input,
            approval: { id: interactionId, approved: outcome === 'accepted' },
          }
        : part,
    );
  }

  async #settled(event: Event<'call.settled'>): Promise<void> {
    const { callId, outcome, output, error, reason, cause } = event.data;
    await this.#update(event.scope?.turnId, callId, (part): ToolUIPart => {
      const base = {
        type: part.type,
        toolCallId: part.toolCallId,
        input: part.input,
      };
      if (outcome === 'completed') {
        return { ...base, state: 'output-available', output };
      }
      if (
        outcome === 'rejected' &&
        cause !== undefined &&
        'interactionId' in cause &&
        typeof cause.interactionId === 'string'
      ) {
        return {
          ...base,
          state: 'output-denied',
          approval: { id: cause.interactionId, approved: false },
        };
      }
      return {
        ...base,
        state: 'output-error',
        errorText: error?.message ?? reason ?? outcome,
      };
    });
  }

  /** Replaces the tool part of `callId` (every tool part when absent) in the turn's assistant message. */
  async #update(
    turnId: string | undefined,
    callId: string | undefined,
    next: (part: ToolUIPart) => ToolUIPart,
  ): Promise<void> {
    if (turnId === undefined) return;
    const message = await this.#assistant(turnId);
    message.parts = message.parts.map((part) =>
      isToolUIPart(part) &&
      part.type !== 'dynamic-tool' &&
      (callId === undefined || part.toolCallId === callId)
        ? next(part)
        : part,
    );
  }

  async #assistant(turnId: string): Promise<UIMessage> {
    const id = agentTurnId(this.#conversation, this.#sessionId, turnId);
    const dirty = this.#dirty.get(id);
    if (dirty !== undefined) return dirty;
    const stored = await this.#message(id);
    if (stored !== undefined) {
      this.#dirty.set(id, stored);
      return stored;
    }
    const created: UIMessage = { id, role: 'assistant', parts: [] };
    this.#create(created);
    return created;
  }

  #create(message: UIMessage): void {
    this.#dirty.set(message.id, message);
    this.#created.push(message.id);
  }

  async #has(id: string): Promise<boolean> {
    return this.#dirty.has(id) || (await this.#message(id)) !== undefined;
  }

  async #message(id: string): Promise<UIMessage | undefined> {
    const dirty = this.#dirty.get(id);
    if (dirty !== undefined) return dirty;
    const stored = await this.#store.getMessage(id);
    return stored === undefined ? undefined : uiMessage.parse(stored.data);
  }

  /** A root's first user message becomes its preview, as sessions' `AgentThread` keeps it. */
  async #preview(message: UIMessage): Promise<void> {
    const preview = sessionPreview(message);
    if (preview === undefined) return;
    await this.#store.updateChat(this.#conversation.chatId, (chat) => {
      const thread = AgentThread.fromMetadata(
        this.#conversation,
        chat.metadata,
      );
      if (
        thread === undefined ||
        !thread.path.isRoot ||
        thread.preview !== undefined
      ) {
        return undefined;
      }
      return {
        metadata: thread.withPreview(preview).toMetadata(chat.metadata),
      };
    });
  }
}
