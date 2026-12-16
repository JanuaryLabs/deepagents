import { type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { basePath } from 'hono/route';
import { validate as validateUuid } from 'uuid';
import z from 'zod';

import { type ConversationId } from '@deepagents/sessions';

import type {
  AgentHost,
  AgentObservation,
} from '../../runtime/agent-runtime.ts';

export type HttpEnv = { Variables: { userId: string } };

export interface HttpRuntime extends Pick<
  AgentHost,
  | 'archiveSession'
  | 'createSession'
  | 'deleteSession'
  | 'enqueue'
  | 'info'
  | 'listHistory'
  | 'plugin'
  | 'sessionExists'
  | 'setSessionTitle'
  | 'subscribeConversationStatus'
  | 'unarchiveSession'
> {
  observe(
    conversation: ConversationId,
  ): Pick<AgentObservation, 'cancel' | 'read' | 'resume' | 'status'>;
}

export const SESSION_ROUTE_PATH = '/session/:sessionId';

/** Where the host mounted this API, without a trailing slash; empty at `/`. */
export function mountPath(context: Context): string {
  return basePath(context).replace(/\/$/, '');
}

export const NO_STORE = { 'cache-control': 'no-store' } as const;
export const sessionIdSchema = z.string().refine(validateUuid);

export async function requireSession(
  runtime: HttpRuntime,
  conversation: ConversationId,
): Promise<void> {
  if (await runtime.sessionExists(conversation)) return;
  throw new HTTPException(404, {
    message: 'Session not found',
    cause: {
      code: 'zukhruf/session-not-found',
      detail: `Session ${conversation.chatId} does not exist`,
    },
  });
}

export function methodNotAllowed(
  context: Context<HttpEnv>,
  allow: string,
): never {
  context.header('Allow', allow);
  throw new HTTPException(405, {
    message: 'Method not allowed',
    cause: {
      code: 'api/method-not-allowed',
      detail: `This endpoint only accepts ${allow} requests`,
    },
  });
}
