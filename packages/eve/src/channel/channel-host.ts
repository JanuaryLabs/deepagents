import { PostgresUniqueConstraintViolationError } from '@zukhruf/sql/postgres';
import type { RouteHandlerArgs } from 'eve/channels';
import type { AuthResult } from 'eve/channels/auth';
import { SessionNotActiveError } from 'eve/sessions';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { randomUUID } from 'node:crypto';

import {
  type ConversationId,
  ConversationNotFoundError,
  conversationNamespace,
} from '@deepagents/sessions';

import type { MirroredSession, SessionMirror } from '../mirror/index.ts';
import { RetentionNotDefaultError } from '../mirror/retention-not-default-error.ts';
import type { RegenerateMarks } from '../regenerate/index.ts';
import type { Uploads } from '../uploads/index.ts';

/** The channel's router: eve's route arguments as its bindings, and the caller eve's route auth admitted. */
export type ChannelEnv = {
  Bindings: { readonly args: RouteHandlerArgs };
  Variables: { readonly auth: AuthResult };
};

/** What the turn routes reach besides the request: the mirror, the marks and the per-session lock. */
export interface ChannelHost {
  mirror(): Promise<SessionMirror>;
  readonly marks: RegenerateMarks;
  /** The composer's uploads, when the host composed them; their reminder joins each message that attaches files. */
  readonly uploads?: Uploads;
  /** Runs `task` while no other send or regenerate of the eve session runs, on any process. */
  serialized<T>(sessionId: string, task: () => Promise<T>): Promise<T>;
}

export const NO_STORE = { 'cache-control': 'no-store' } as const;

export function methodNotAllowed(context: Context, allow: string): never {
  context.header('Allow', allow);
  throw new HTTPException(405, {
    message: 'Method not allowed',
    cause: {
      code: 'api/method-not-allowed',
      detail: `This endpoint only accepts ${allow} requests`,
    },
  });
}

/** The conversation a route names: the caller's own chat id, so one user's chat id never reaches another user's session. */
export function callerConversation(
  auth: AuthResult,
  sessionId: string,
): ConversationId {
  return { chatId: sessionId, userId: auth.principalId };
}

/**
 * The mirrored session of a conversation its caller owns and this agent
 * registered (`ownedBy`).
 */
export async function ownSession(
  mirror: SessionMirror,
  args: RouteHandlerArgs,
  conversation: ConversationId,
): Promise<MirroredSession> {
  return ownedBy(args, conversation, await mirror.session(conversation));
}

/**
 * `mirrored`, when this agent registered it: agents can share one mirror
 * schema, and another agent's chat reads as absent
 * (`ConversationNotFoundError`), as the old engine's routes answer another
 * runtime's chat.
 */
export async function ownedBy(
  args: RouteHandlerArgs,
  conversation: ConversationId,
  mirrored: MirroredSession,
): Promise<MirroredSession> {
  if (mirrored.agentName !== (await args.describe()).name) {
    throw new ConversationNotFoundError(conversation.chatId);
  }
  return mirrored;
}

/**
 * The conversation a `receive` starts for its sender's principal: one chat
 * per idempotency key and principal, so a redelivered send reaches the chat
 * the first one started, as eve's Slack channel derives a threadless
 * target's thread from the key. The chat id is a UUID, as the session
 * routes take it: the v5 UUID of the principal and the key.
 */
export function receivedConversation(
  userId: string,
  idempotencyKey: string | undefined,
): ConversationId {
  return {
    chatId:
      idempotencyKey === undefined
        ? randomUUID()
        : conversationNamespace({ userId, chatId: idempotencyKey }),
    userId,
  };
}

/** The conversation's channel address: one user's chat id never reaches another user's session. */
export function address(conversation: ConversationId): string {
  return JSON.stringify([conversation.userId, conversation.chatId]);
}

/** The mirrored session of a conversation its caller owns; `undefined` when the mirror has none for the caller. */
export async function registered(
  mirror: SessionMirror,
  conversation: ConversationId,
): Promise<MirroredSession | undefined> {
  try {
    return await mirror.session(conversation);
  } catch (error) {
    if (error instanceof ConversationNotFoundError) return undefined;
    throw error;
  }
}

/**
 * A new conversation's eve session, registered in the mirror before its
 * first send (ADR 0006) under the agent's own name. A chat id the mirror
 * holds for another user, or deleted, is refused as absent: a deleted one
 * before eve makes a session. When the mirror refuses the registration, the
 * session at the conversation's address is ended, also one that an earlier
 * call left there when its process died before it registered. Any other
 * failure leaves the session to the next call, which registers it.
 */
export async function started(
  args: RouteHandlerArgs,
  mirror: SessionMirror,
  conversation: ConversationId,
  auth: AuthResult,
): Promise<MirroredSession> {
  await mirror.refuseDeleted(conversation);
  const { session } = await args.from(address(conversation)).create({ auth });
  const agentName = (await args.describe()).name;
  try {
    await mirror.register({ sessionId: session.id, conversation, agentName });
  } catch (error) {
    if (refusedForGood(error)) await ended(() => session.end({ auth }));
    if (isUniqueViolation(error)) {
      throw new ConversationNotFoundError(conversation.chatId);
    }
    throw error;
  }
  return { sessionId: session.id, agentName };
}

/**
 * Whether `register` refuses the conversation's session on every repeat: the
 * chat id was deleted, the registry holds it for another session, or eve
 * keeps the session's run data for less than the mirror needs.
 */
export function refusedForGood(error: unknown): boolean {
  return (
    error instanceof ConversationNotFoundError ||
    error instanceof RetentionNotDefaultError ||
    isUniqueViolation(error)
  );
}

/** Runs `end`, eve's end of a session; one that has already ended stays so. */
export async function ended(end: () => Promise<unknown>): Promise<void> {
  try {
    await end();
  } catch (error) {
    if (!SessionNotActiveError.is(error)) throw error;
  }
}

/** Postgres' `unique_violation`: the mirror's registry already holds the chat id for another conversation. */
function isUniqueViolation(error: unknown): boolean {
  return error instanceof PostgresUniqueConstraintViolationError;
}
