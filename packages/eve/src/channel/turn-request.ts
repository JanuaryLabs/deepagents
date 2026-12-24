import { type UIMessage, isToolUIPart, safeValidateUIMessages } from 'ai';
import { type MessagePart, parseAnswers } from 'eve/client';
import { HTTPException } from 'hono/http-exception';
import { hash } from 'node:crypto';
import type { z } from 'zod';

import type { turnBodySchema } from '@deepagents/sessions';

/**
 * What a `POST /session/:sessionId` asks for: a person's message to send, the
 * answers an assistant message gives to the turn's approvals, or a regenerate
 * of the latest answer.
 */
export type TurnRequest =
  | { readonly kind: 'message'; readonly message: UIMessage }
  | {
      readonly kind: 'answers';
      /** The assistant message the answers come on: the turn whose approvals they answer. */
      readonly turnId: string;
      readonly answers: ReturnType<typeof parseAnswers>;
    }
  | { readonly kind: 'regenerate' };

/**
 * A turn is stored as jsonb, and Postgres refuses U+0000 (22P05) and a lone
 * UTF-16 surrogate (22P02) in any string of it, so such a turn is a 400
 * before any write, not a 500 after one (#5942). Copy of the old engine's
 * `holdsUnstorableString` (packages/agent/src/plugins/http/turn-routes.ts),
 * which this package may not import (ADR 0001). Strike 2: both stay, and the
 * copy ends only by extraction at a third consumer; mirror a fix in both.
 */
function holdsUnstorableString(value: unknown): boolean {
  if (typeof value === 'string')
    return value.includes('\0') || !value.isWellFormed();
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(
    ([key, item]) => holdsUnstorableString(key) || holdsUnstorableString(item),
  );
}

export async function turnRequest(
  body: z.infer<typeof turnBodySchema>,
): Promise<TurnRequest> {
  if (holdsUnstorableString(body))
    throw new HTTPException(400, {
      message: 'Invalid message',
      cause: {
        code: 'api/validation-failed',
        detail: 'Text must not hold U+0000 or a lone surrogate',
      },
    });
  const result = await safeValidateUIMessages({ messages: [body.message] });
  if (!result.success)
    throw new HTTPException(400, {
      message: 'Invalid message',
      cause: { code: 'api/validation-failed', detail: result.error.message },
    });
  const message = result.data.at(0);
  if (message === undefined || message.role === 'system')
    throw new HTTPException(400, {
      message: 'Invalid message',
      cause: {
        code: 'api/validation-failed',
        detail: 'System messages are not accepted',
      },
    });
  if (message.role === 'assistant') {
    if (body.trigger === 'regenerate-message')
      throw new HTTPException(400, {
        message: 'Invalid message',
        cause: {
          code: 'api/validation-failed',
          detail:
            'Regeneration requires the user message preceding the assistant response',
        },
      });
    const answers = approvalAnswers(message);
    if (answers.length === 0)
      throw new HTTPException(400, {
        message: 'Invalid message',
        cause: {
          code: 'api/validation-failed',
          detail: 'An assistant message must answer an approval',
        },
      });
    return { kind: 'answers', turnId: message.id, answers };
  }
  return body.trigger === 'regenerate-message'
    ? { kind: 'regenerate' }
    : { kind: 'message', message };
}

/** Each approval the message answers, as eve's answer to the interaction the approval id names. */
function approvalAnswers(message: UIMessage): ReturnType<typeof parseAnswers> {
  return parseAnswers(
    message.parts.flatMap((part) =>
      isToolUIPart(part) && part.state === 'approval-responded'
        ? [
            {
              interactionId: part.approval.id,
              optionId: part.approval.approved ? 'approve' : 'deny',
            },
          ]
        : [],
    ),
  );
}

/**
 * SHA-256 of the message's parts as JSON with every object's keys sorted, so
 * a resend's key order does not matter. Copy of the old engine's
 * `AgentControlPlane.#digest` (packages/agent/src/control-plane/agent-control-plane.ts),
 * which this package may not import (ADR 0001). Strike 2: both stay, and the
 * copy ends only by extraction at a third consumer (#8926); mirror a fix in
 * both until then.
 */
export function messageDigest(message: UIMessage): string {
  return hash(
    'sha256',
    JSON.stringify(message.parts, (_key, value: unknown) =>
      value !== null && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).toSorted(([a], [b]) =>
              a < b ? -1 : a > b ? 1 : 0,
            ),
          )
        : value,
    ),
  );
}

/** A person's message as eve takes it: its text, and each file by its URL; a `data:` URL is sent as its bytes. */
export async function messageParts(message: UIMessage): Promise<MessagePart[]> {
  const parts: MessagePart[] = [];
  for (const part of message.parts) {
    if (part.type === 'text') parts.push({ type: 'text', text: part.text });
    if (part.type !== 'file') continue;
    const url = new URL(part.url);
    parts.push({
      type: 'file',
      mediaType: part.mediaType,
      data:
        url.protocol === 'data:'
          ? new Uint8Array(await (await fetch(url)).arrayBuffer())
          : url,
      ...(part.filename === undefined ? {} : { filename: part.filename }),
    });
  }
  return parts;
}
