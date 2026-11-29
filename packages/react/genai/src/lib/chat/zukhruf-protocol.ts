import type { UIMessage } from 'ai';
import { z } from 'zod';

import type { ComposerMediaType } from '@deepagents/react-input/browser';

/** One `GET /info` capability: its `href`, mount-relative as served, and the details its plugin adds. */
export interface ZukhrufCapability {
  readonly href: string;
  readonly [detail: string]: unknown;
}

export interface ZukhrufUploadsCapability extends ZukhrufCapability {
  readonly mediaTypes: readonly ComposerMediaType[];
  readonly maxBytes: number;
}

/**
 * `GET /info`'s `capabilities`: the protocol's own entries typed, a plugin's
 * passed through. The session actions share the session collection's href:
 * POST `{href}/:id/archive`, `/unarchive` and `/title`, DELETE `{href}/:id`.
 */
export interface ZukhrufCapabilities {
  readonly chat: ZukhrufCapability;
  readonly history: ZukhrufCapability;
  readonly events: ZukhrufCapability;
  readonly archive?: ZukhrufCapability;
  readonly unarchive?: ZukhrufCapability;
  readonly delete?: ZukhrufCapability;
  readonly title?: ZukhrufCapability;
  readonly uploads?: ZukhrufUploadsCapability;
  readonly [name: string]: ZukhrufCapability | undefined;
}

/** Codex's thread status: `active` while a turn is queued or running, or waits on the user. */
export type ZukhrufConversationStatus =
  | { readonly type: 'idle' }
  | {
      readonly type: 'active';
      readonly activeFlags: readonly (
        'waitingOnApproval' | 'waitingOnUserInput'
      )[];
    }
  | { readonly type: 'systemError' };

export interface ZukhrufChildActivity {
  readonly id: string;
  readonly type: 'spawn' | 'message' | 'followup' | 'interrupt' | 'completion';
  readonly at: number;
  readonly actorPath: string;
  readonly targetPath: string;
  readonly streamId: string;
  readonly outcome?: 'completed' | 'failed' | 'cancelled';
}

/** A subagent of a conversation's tree and the latest receipt of each kind of operation on it. */
export interface ZukhrufChildProgress {
  readonly chatId: string;
  readonly treeId: string;
  readonly path: string;
  readonly parentChatId: string;
  readonly declarationName: string;
  readonly state:
    | 'pending'
    | 'queued'
    | 'running'
    | 'waitingOnApproval'
    | 'waitingOnUserInput'
    | 'completed'
    | 'failed'
    | 'interrupted';
  readonly activities: Readonly<
    Partial<Record<ZukhrufChildActivity['type'], ZukhrufChildActivity>>
  >;
}

/** One conversation of `GET /history`. */
export interface ZukhrufHistoryItem {
  readonly chatId: string;
  readonly userId: string;
  readonly title?: string;
  /** The first user message as one line, until the conversation has a title. */
  readonly preview?: string;
  readonly archivedAt?: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly messageCount: number;
  readonly status: ZukhrufConversationStatus;
  readonly children?: readonly ZukhrufChildProgress[];
}

/** One turn of a session, as Codex's `Turn`: the ids of the `messages` it holds. */
export interface ZukhrufTurn {
  readonly turnId: string;
  readonly status: 'completed' | 'interrupted' | 'failed' | 'inProgress';
  readonly messageIds: readonly string[];
  readonly error?: string;
}

/** `GET /events` (re)opened, or a server source reset: read `history()` again. */
export interface ZukhrufReadyEvent {
  readonly type: 'ready';
}

export interface ZukhrufConversationStatusEvent {
  readonly type: 'change';
  readonly resource: 'conversation';
  readonly id: string;
  readonly status: ZukhrufConversationStatus;
  /** Set when the change is a subagent's; `child.chatId === id`. */
  readonly child?: ZukhrufChildProgress;
}

export interface ZukhrufConversationTitleEvent {
  readonly type: 'change';
  readonly resource: 'conversation';
  readonly id: string;
  readonly title: string;
}

export interface ZukhrufConversationLifecycleEvent {
  readonly type: 'change';
  readonly resource: 'conversation';
  readonly id: string;
  readonly lifecycle: 'archived' | 'unarchived' | 'deleted';
}

/** The schedules plugin's task was created, changed or removed. */
export interface ZukhrufScheduleTaskEvent {
  readonly type: 'change';
  readonly resource: 'schedule-task';
  readonly id: string;
}

/** The schedules plugin's task `taskId` started or finished a run. */
export interface ZukhrufScheduleRunEvent {
  readonly type: 'change';
  readonly resource: 'schedule-run';
  readonly id: string;
  readonly taskId: string;
}

/** The wire tells these apart by key: narrow with `'status' in event`, `'title' in event` or `'lifecycle' in event`. */
export type ZukhrufConversationEvent =
  | ZukhrufConversationStatusEvent
  | ZukhrufConversationTitleEvent
  | ZukhrufConversationLifecycleEvent;

/** One event of `GET /events`. */
export type ZukhrufEvent =
  | ZukhrufReadyEvent
  | ZukhrufConversationEvent
  | ZukhrufScheduleTaskEvent
  | ZukhrufScheduleRunEvent;

/** An opened conversation: what a chat starts from. */
export interface ZukhrufSession {
  readonly messages: UIMessage[];
  /** A turn is queued, running or waiting on the user, so the chat reconnects to its stream. */
  readonly resume: boolean;
  readonly turns: readonly ZukhrufTurn[];
  readonly archivedAt?: number;
}

const capabilitySchema = z.looseObject({ href: z.string() });

const capabilitiesSchema: z.ZodType<ZukhrufCapabilities> = z
  .looseObject({
    chat: capabilitySchema,
    history: capabilitySchema,
    events: capabilitySchema,
    archive: capabilitySchema.optional(),
    unarchive: capabilitySchema.optional(),
    delete: capabilitySchema.optional(),
    title: capabilitySchema.optional(),
    uploads: capabilitySchema
      .extend({
        mediaTypes: z.array(
          z.templateLiteral([
            z.enum(['image', 'video', 'audio']),
            '/',
            z.string(),
          ]),
        ),
        maxBytes: z.int().positive(),
      })
      .optional(),
  })
  .catchall(capabilitySchema);

export const infoSchema = z.looseObject({ capabilities: capabilitiesSchema });

const conversationStatusSchema: z.ZodType<ZukhrufConversationStatus> =
  z.discriminatedUnion('type', [
    z.looseObject({ type: z.literal('idle') }),
    z.looseObject({
      type: z.literal('active'),
      activeFlags: z.array(z.enum(['waitingOnApproval', 'waitingOnUserInput'])),
    }),
    z.looseObject({ type: z.literal('systemError') }),
  ]);

const childActivitySchema = z.looseObject({
  id: z.string(),
  type: z.enum(['spawn', 'message', 'followup', 'interrupt', 'completion']),
  at: z.number(),
  actorPath: z.string(),
  targetPath: z.string(),
  streamId: z.string(),
  outcome: z.enum(['completed', 'failed', 'cancelled']).optional(),
});

const childProgressSchema: z.ZodType<ZukhrufChildProgress> = z.looseObject({
  chatId: z.string(),
  treeId: z.string(),
  path: z.string(),
  parentChatId: z.string(),
  declarationName: z.string(),
  state: z.enum([
    'pending',
    'queued',
    'running',
    'waitingOnApproval',
    'waitingOnUserInput',
    'completed',
    'failed',
    'interrupted',
  ]),
  activities: z.partialRecord(
    childActivitySchema.shape.type,
    childActivitySchema,
  ),
});

export const historySchema: z.ZodType<ZukhrufHistoryItem[]> = z.array(
  z.looseObject({
    chatId: z.string(),
    userId: z.string(),
    title: z.string().optional(),
    preview: z.string().optional(),
    archivedAt: z.number().optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
    messageCount: z.int().nonnegative(),
    status: conversationStatusSchema,
    children: z.array(childProgressSchema).optional(),
  }),
);

const conversationChange = {
  type: z.literal('change'),
  resource: z.literal('conversation'),
  id: z.string(),
};

/** Strict objects, so that one event cannot read as two of the conversation shapes. */
export const eventSchema: z.ZodType<ZukhrufEvent> = z.union([
  z.strictObject({ type: z.literal('ready') }),
  z
    .strictObject({
      ...conversationChange,
      status: conversationStatusSchema,
      child: childProgressSchema.optional(),
    })
    .refine(({ id, child }) => child === undefined || child.chatId === id),
  z.strictObject({ ...conversationChange, title: z.string() }),
  z.strictObject({
    ...conversationChange,
    lifecycle: z.enum(['archived', 'unarchived', 'deleted']),
  }),
  z.strictObject({
    type: z.literal('change'),
    resource: z.literal('schedule-task'),
    id: z.string(),
  }),
  z.strictObject({
    type: z.literal('change'),
    resource: z.literal('schedule-run'),
    id: z.string(),
    taskId: z.string(),
  }),
]);

const turnSchema: z.ZodType<ZukhrufTurn> = z.looseObject({
  turnId: z.string(),
  status: z.enum(['completed', 'interrupted', 'failed', 'inProgress']),
  messageIds: z.array(z.string()),
  error: z.string().optional(),
});

/** `GET /session/:id`; `validateUIMessages` checks each message. */
export const sessionBodySchema = z.looseObject({
  messages: z.array(z.unknown()),
  turns: z.array(turnSchema),
  status: conversationStatusSchema,
  archivedAt: z.number().optional(),
});

/** The 404 body of a session the user has none of. */
export const sessionNotFoundSchema = z.looseObject({
  cause: z.looseObject({ code: z.literal('zukhruf/session-not-found') }),
});

export const uploadReceiptSchema = z.strictObject({
  path: z.string().startsWith('/'),
  name: z.string().min(1),
  mediaType: z.enum([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'image/heic',
    'image/heif',
    'video/mp4',
    'video/quicktime',
    'audio/mpeg',
    'audio/mp4',
    'audio/wav',
  ]),
  size: z.int().nonnegative(),
  url: z.url(),
});

/** A file the user attached, as the upload route stored it in the sandbox. */
export type UploadReceipt = z.infer<typeof uploadReceiptSchema>;
