import type { RouteHandlerArgs } from 'eve/channels';
import type { AuthResult } from 'eve/channels/auth';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';

import {
  type ConversationId,
  ConversationNotFoundError,
} from '@deepagents/sessions';

import type { MirroredSession, SessionMirror } from '../mirror/index.ts';
import type { RegenerateMarks } from '../regenerate/index.ts';

/** The channel's router: eve's route arguments as its bindings, and the caller eve's route auth admitted. */
export type ChannelEnv = {
  Bindings: { readonly args: RouteHandlerArgs };
  Variables: { readonly auth: AuthResult };
};

/** What the turn routes reach besides the request: the mirror, the marks and the per-session lock. */
export interface ChannelHost {
  mirror(): Promise<SessionMirror>;
  readonly marks: RegenerateMarks;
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
