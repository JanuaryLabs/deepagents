import type { JSONSchema7 } from 'ai';
import { validate as validateUuid } from 'uuid';
import { z } from 'zod';

import { elementsSchema } from '@deepagents/elements';

import type { ChildProgress } from './conversation-status/child-progress.ts';
import type { ConversationStatus } from './conversation-status/status.ts';

/** The `:sessionId` of every session route, and the `sessionId` of a turn body. */
export const sessionIdSchema = z.string().refine(validateUuid);

/** The body of `POST /session/:sessionId/title`. */
export const titleBodySchema = z.strictObject({ title: z.string() });

/** The `archived` query of `GET /history`: absent or `'false'` lists the active sessions. */
export const historyArchivedSchema = z.enum(['true', 'false']).optional();

/** One root session of the `GET /history` response, and the body `POST /session/:sessionId/unarchive` answers with. */
export interface AgentHistoryItem {
  readonly chatId: string;
  readonly userId: string;
  readonly title?: string;
  /** The session's first user message as one line of at most 60 graphemes, stored when it was admitted. */
  readonly preview?: string;
  /** When the session was archived; absent while it is not. */
  readonly archivedAt?: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly messageCount: number;
  readonly status: ConversationStatus;
  readonly children?: readonly ChildProgress[];
}

const jsonSchema = z.custom<JSONSchema7>(
  (value) =>
    typeof value === 'object' && value !== null && !Array.isArray(value),
);
const clientToolsSchema = z
  .record(
    z.string().min(1),
    z.strictObject({
      inputSchema: jsonSchema,
      description: z.string().min(1),
    }),
  )
  .optional();

/** The body of `POST /session/:sessionId`, which submits a turn. */
export const turnBodySchema = z.strictObject({
  sessionId: sessionIdSchema,
  message: z.unknown(),
  trigger: z.enum(['submit-message', 'regenerate-message']),
  tools: clientToolsSchema,
  elements: elementsSchema,
});

/** The headers of the 202 that accepts a turn. */
export const ZUKHRUF_SESSION_ID_HEADER = 'x-zukhruf-session-id';
export const ZUKHRUF_TURN_ID_HEADER = 'x-zukhruf-turn-id';

/** An event of `GET /events`: `ready` once subscribed (and again after a reset), then each change. */
export type OwnerEvent =
  | { readonly type: 'ready' }
  | {
      readonly type: 'change';
      readonly resource: string;
      readonly id: string;
      readonly [key: string]: unknown;
    };

/** The `resource: 'conversation'` events `GET /events` sends: a status change, a rename, or an archive, unarchive or delete. */
export type ConversationOwnerEvent =
  | {
      readonly type: 'change';
      readonly resource: 'conversation';
      readonly id: string;
      readonly status: ConversationStatus;
      /** Set when the change is a subagent's; `child.chatId === id`. */
      readonly child?: ChildProgress;
    }
  | {
      readonly type: 'change';
      readonly resource: 'conversation';
      readonly id: string;
      readonly title: string;
    }
  | {
      readonly type: 'change';
      readonly resource: 'conversation';
      readonly id: string;
      readonly lifecycle: 'archived' | 'unarchived' | 'deleted';
    };
