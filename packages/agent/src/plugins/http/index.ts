import { validate } from '@sdk-it/hono/runtime';
import {
  type JSONSchema7,
  type UIMessage,
  createUIMessageStreamResponse,
  safeValidateUIMessages,
} from 'ai';
import { type Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { basePath } from 'hono/route';
import { streamSSE } from 'hono/streaming';
import { validate as validateUuid } from 'uuid';
import z from 'zod';

import { elementsSchema } from '@deepagents/elements';

import type { AgentThreadLimitError } from '../../control-plane/agent-thread-limit-error.ts';
import { agentTurnIdSchema } from '../../control-plane/agent-turn-id.ts';
import type {
  ConversationArchivedError,
  ConversationNotArchivedError,
} from '../../control-plane/conversation-archived-error.ts';
import type { ConversationNotFoundError } from '../../control-plane/conversation-not-found-error.ts';
import type { EmptySessionTitleError } from '../../control-plane/empty-session-title-error.ts';
import type { MessageIdReusedError } from '../../control-plane/message-id-reused-error.ts';
import type { StaleTurnError } from '../../control-plane/stale-turn-error.ts';
import type { TurnNotFoundError } from '../../control-plane/turn-not-found-error.ts';
import { isNamedError } from '../../is-named-error.ts';
import type { ConversationId } from '../../mailbox/types.ts';
import type {
  AgentHost,
  AgentObservation,
  AgentPluginDefinition,
  AgentPluginInitialization,
  TurnCancellation,
} from '../../runtime/agent-runtime.ts';
import type { ChildProgress } from '../../runtime/conversation-status/child-progress.ts';
import type { ConversationStatus } from '../../runtime/conversation-status/projector.ts';

export type HttpEnv = { Variables: { userId: string } };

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

type OwnerEventNotification =
  Exclude<OwnerEvent, { type: 'ready' }> | { readonly type: 'reset' };

export type OwnerEventSource = (
  userId: string,
  signal: AbortSignal,
) => Promise<AsyncIterable<OwnerEventNotification>>;

/** A discoverable feature: its route under the mount plus any detail the client needs to use it. */
export interface HttpCapability {
  readonly path: string;
  readonly [detail: string]: unknown;
}

export interface HttpContribution {
  readonly capabilities: Readonly<Record<string, HttpCapability>>;
  readonly publicRoutes?: Hono<HttpEnv>;
  readonly authenticatedRoutes?: Hono<HttpEnv>;
  readonly events?: OwnerEventSource;
}

export interface HttpProjection {
  project(runtime: HttpRuntime): HttpContribution;
}

export function projectHttp<Running extends object>(
  definition: AgentPluginDefinition<Running>,
  project: (
    plugin: AgentPluginInitialization & Running,
    runtime: HttpRuntime,
  ) => HttpContribution,
): HttpProjection {
  return {
    project(runtime) {
      return project(runtime.plugin(definition), runtime);
    },
  };
}

const SESSION_ROUTE_PATH = '/session/:sessionId';
const SESSION_CANCEL_ROUTE_PATH = '/session/:sessionId/cancel';
const SESSION_ARCHIVE_ROUTE_PATH = '/session/:sessionId/archive';
const SESSION_UNARCHIVE_ROUTE_PATH = '/session/:sessionId/unarchive';
const SESSION_TITLE_ROUTE_PATH = '/session/:sessionId/title';
const SESSION_STREAM_ROUTE_PATH = '/session/:sessionId/stream';
const EVENTS_ROUTE_PATH = '/events';
const SESSION_TURN_ROUTE_PATH = '/session/:sessionId/turn/:turnId';
const SESSION_TURN_CANCEL_ROUTE_PATH =
  '/session/:sessionId/turn/:turnId/cancel';
const HISTORY_ROUTE_PATH = '/history';
const INFO_ROUTE_PATH = '/info';
const HEALTH_ROUTE_PATH = '/health';
export const ZUKHRUF_SESSION_ID_HEADER = 'x-zukhruf-session-id';
export const ZUKHRUF_TURN_ID_HEADER = 'x-zukhruf-turn-id';

/** Where the host mounted this API, without a trailing slash; empty at `/`. */
export function mountPath(context: Context): string {
  return basePath(context).replace(/\/$/, '');
}

const NO_STORE = { 'cache-control': 'no-store' } as const;
const sessionIdSchema = z.string().refine(validateUuid);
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
const titleBodySchema = z.strictObject({ title: z.string() });
const turnBodySchema = z.strictObject({
  sessionId: sessionIdSchema,
  message: z.unknown(),
  trigger: z.enum(['submit-message', 'regenerate-message']),
  tools: clientToolsSchema,
  elements: elementsSchema,
});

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

/** Mount at the host-selected path with `app.route(path, http(runtime))`. */
export function http(
  runtime: HttpRuntime,
  ...projections: readonly HttpProjection[]
) {
  const contributions = projections.map((projection) =>
    projection.project(runtime),
  );
  const capabilities: Record<string, HttpCapability> = {
    history: { path: HISTORY_ROUTE_PATH },
    chat: { path: '/session' },
    events: { path: EVENTS_ROUTE_PATH },
    archive: { path: '/session' },
    unarchive: { path: '/session' },
    delete: { path: '/session' },
    title: { path: '/session' },
  };
  for (const { capabilities: contributed } of contributions) {
    for (const [name, capability] of Object.entries(contributed)) {
      if (!name.trim() || name !== name.trim()) {
        throw new Error(
          `http: capability name "${name}" must be non-empty without surrounding whitespace`,
        );
      }
      if (!capability.path.startsWith('/')) {
        throw new Error(`http: capability "${name}" must use an absolute path`);
      }
      if (Object.hasOwn(capabilities, name)) {
        throw new Error(`http: duplicate capability "${name}"`);
      }
      capabilities[name] = capability;
    }
  }
  const app = new Hono<HttpEnv>();
  app.onError((error, context) => {
    if (error instanceof HTTPException) {
      return context.json(
        { cause: error.cause, error: error.message },
        error.status,
        NO_STORE,
      );
    }
    if (
      isNamedError<ConversationNotFoundError>(
        error,
        'ConversationNotFoundError',
      )
    ) {
      return context.json(
        {
          cause: {
            code: 'zukhruf/session-not-found',
            detail: `Session ${error.chatId} does not exist`,
          },
          error: 'Session not found',
        },
        404,
        NO_STORE,
      );
    }
    if (isNamedError<TurnNotFoundError>(error, 'TurnNotFoundError')) {
      return context.json(
        {
          cause: {
            code: 'zukhruf/session-turn-not-found',
            detail: `Turn ${error.turnId} does not exist in session ${context.req.param('sessionId')}`,
          },
          error: 'Session turn not found',
        },
        404,
        NO_STORE,
      );
    }
    if (isNamedError<MessageIdReusedError>(error, 'MessageIdReusedError')) {
      return context.json(
        {
          cause: {
            code: 'zukhruf/session-message-id-reused',
            detail: `Message ${error.messageId} of session ${error.sessionId} was already submitted with other content`,
          },
          error: 'Message id is reused',
        },
        409,
        NO_STORE,
      );
    }
    if (isNamedError<StaleTurnError>(error, 'StaleTurnError')) {
      return context.json(
        {
          cause: {
            code: 'zukhruf/session-turn-stale',
            detail: `Turn ${error.turnId} is not the latest turn of session ${context.req.param('sessionId')}`,
          },
          error: 'Session turn is stale',
        },
        409,
        NO_STORE,
      );
    }
    if (
      isNamedError<ConversationArchivedError>(
        error,
        'ConversationArchivedError',
      )
    ) {
      return context.json(
        {
          cause: {
            code: 'zukhruf/session-archived',
            detail: `Session ${error.chatId} is archived; unarchive it first`,
          },
          error: 'Session is archived',
        },
        409,
        NO_STORE,
      );
    }
    if (
      isNamedError<ConversationNotArchivedError>(
        error,
        'ConversationNotArchivedError',
      )
    ) {
      return context.json(
        {
          cause: {
            code: 'zukhruf/session-not-archived',
            detail: `Session ${error.chatId} is not archived`,
          },
          error: 'Session is not archived',
        },
        409,
        NO_STORE,
      );
    }
    if (isNamedError<EmptySessionTitleError>(error, 'EmptySessionTitleError')) {
      return context.json(
        {
          cause: {
            code: 'zukhruf/session-title-empty',
            detail: `Session ${error.chatId} cannot take an empty title`,
          },
          error: 'Session title is empty',
        },
        400,
        NO_STORE,
      );
    }
    if (isNamedError<AgentThreadLimitError>(error, 'AgentThreadLimitError')) {
      return context.json(
        {
          cause: {
            code: 'zukhruf/agent-thread-limit',
            detail: `Every agent slot of session ${context.req.param('sessionId')}'s tree is busy; retry when one finishes`,
          },
          error: 'Agent thread limit reached',
        },
        429,
        NO_STORE,
      );
    }
    throw error;
  });

  app.on(['GET', 'HEAD'], HEALTH_ROUTE_PATH, (context) =>
    context.req.method === 'HEAD'
      ? context.body(null, 200, NO_STORE)
      : context.json({ ok: true }, 200, NO_STORE),
  );
  app.all(HEALTH_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'GET, HEAD'),
  );

  for (const { publicRoutes } of contributions) {
    if (publicRoutes) app.route('/', publicRoutes);
  }

  app.use('*', async (context, next) => {
    if (!context.get('userId')?.trim()) {
      throw new HTTPException(401, {
        message: 'Authentication required',
        cause: {
          code: 'api/unauthenticated',
          detail: 'Authentication required to access Zukhruf',
        },
      });
    }
    await next();
  });

  app.get(INFO_ROUTE_PATH, (context) => {
    const mount = mountPath(context);
    return context.json(
      {
        ...runtime.info,
        capabilities: Object.fromEntries(
          Object.entries(capabilities).map(([name, { path, ...detail }]) => [
            name,
            { href: `${mount}${path}`, ...detail },
          ]),
        ),
      },
      200,
      NO_STORE,
    );
  });
  app.all(INFO_ROUTE_PATH, (context) => methodNotAllowed(context, 'GET'));

  app.get(
    HISTORY_ROUTE_PATH,
    validate((payload) => ({
      archived: {
        select: payload.query.archived,
        against: z.enum(['true', 'false']).optional(),
      },
    })),
    async (context) =>
      context.json(
        await runtime.listHistory(context.get('userId'), {
          archived: context.var.input.archived === 'true',
        }),
        200,
        NO_STORE,
      ),
  );
  app.all(HISTORY_ROUTE_PATH, (context) => methodNotAllowed(context, 'GET'));

  app.get(
    SESSION_ROUTE_PATH,
    validate((payload) => ({
      sessionId: {
        select: payload.params.sessionId,
        against: sessionIdSchema,
      },
    })),
    async (context) => {
      const { sessionId } = context.var.input;
      const conversation = {
        chatId: sessionId,
        userId: context.get('userId'),
      };
      await requireSession(runtime, conversation);
      return context.json(
        { sessionId, ...(await runtime.observe(conversation).read()) },
        200,
        NO_STORE,
      );
    },
  );
  app.post(
    SESSION_ROUTE_PATH,
    validate('application/json', (payload) => ({
      body: {
        select: payload.body,
        against: turnBodySchema,
      },
      sessionId: {
        select: payload.params.sessionId,
        against: sessionIdSchema,
      },
    })),
    async (context) => {
      const { body, sessionId } = context.var.input;
      if (body.sessionId !== sessionId) {
        throw new HTTPException(400, {
          message: 'Invalid session ID',
          cause: {
            code: 'api/validation-failed',
            detail: 'Route and body session IDs must match',
          },
        });
      }
      const conversation = {
        chatId: sessionId,
        userId: context.get('userId'),
      };
      const request = await validateTurnRequest(body);
      if (!(await runtime.sessionExists(conversation))) {
        if (request.message.role !== 'user') {
          throw new HTTPException(400, {
            message: 'Invalid message',
            cause: {
              code: 'api/validation-failed',
              detail: 'A new session must start with a user message',
            },
          });
        }
        if (request.trigger !== 'submit-message') {
          throw new HTTPException(400, {
            message: 'Invalid message',
            cause: {
              code: 'api/validation-failed',
              detail: 'A new session cannot regenerate a response',
            },
          });
        }
        await runtime.createSession(conversation);
      }
      const turn = await runtime.enqueue(conversation, request);

      return accepted(context, sessionId, turn.id);
    },
  );
  // No requireSession: a session whose delete was cut short reads as absent,
  // and deleting it again finishes the delete.
  app.delete(
    SESSION_ROUTE_PATH,
    validate((payload) => ({
      sessionId: {
        select: payload.params.sessionId,
        against: sessionIdSchema,
      },
    })),
    async (context) => {
      await runtime.deleteSession({
        chatId: context.var.input.sessionId,
        userId: context.get('userId'),
      });
      return context.body(null, 204, NO_STORE);
    },
  );
  app.all(SESSION_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'GET, POST, DELETE'),
  );

  app.get(
    SESSION_TURN_ROUTE_PATH,
    validate((payload) => ({
      sessionId: {
        select: payload.params.sessionId,
        against: sessionIdSchema,
      },
      turnId: {
        select: payload.params.turnId,
        against: agentTurnIdSchema,
      },
    })),
    async (context) => {
      const { sessionId, turnId } = context.var.input;
      const conversation = {
        chatId: sessionId,
        userId: context.get('userId'),
      };
      await requireSession(runtime, conversation);
      const status = await runtime.observe(conversation).status(turnId);
      if (!status) {
        throw new HTTPException(404, {
          message: 'Session turn not found',
          cause: {
            code: 'zukhruf/session-turn-not-found',
            detail: `Turn ${turnId} does not exist in session ${sessionId}`,
          },
        });
      }
      return context.json({ sessionId, turnId, ...status }, 200, NO_STORE);
    },
  );
  app.all(SESSION_TURN_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'GET'),
  );

  app.post(
    SESSION_TURN_CANCEL_ROUTE_PATH,
    validate((payload) => ({
      sessionId: {
        select: payload.params.sessionId,
        against: sessionIdSchema,
      },
      turnId: {
        select: payload.params.turnId,
        against: agentTurnIdSchema,
      },
    })),
    async (context) => {
      const { sessionId, turnId } = context.var.input;
      const conversation = {
        chatId: sessionId,
        userId: context.get('userId'),
      };
      await requireSession(runtime, conversation);
      return cancelled(
        context,
        sessionId,
        await runtime.observe(conversation).cancel(turnId),
      );
    },
  );
  app.all(SESSION_TURN_CANCEL_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'POST'),
  );

  app.post(
    SESSION_ARCHIVE_ROUTE_PATH,
    validate((payload) => ({
      sessionId: {
        select: payload.params.sessionId,
        against: sessionIdSchema,
      },
    })),
    async (context) => {
      const conversation = {
        chatId: context.var.input.sessionId,
        userId: context.get('userId'),
      };
      await requireSession(runtime, conversation);
      await runtime.archiveSession(conversation);
      return context.body(null, 204, NO_STORE);
    },
  );
  app.all(SESSION_ARCHIVE_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'POST'),
  );

  app.post(
    SESSION_UNARCHIVE_ROUTE_PATH,
    validate((payload) => ({
      sessionId: {
        select: payload.params.sessionId,
        against: sessionIdSchema,
      },
    })),
    async (context) => {
      const conversation = {
        chatId: context.var.input.sessionId,
        userId: context.get('userId'),
      };
      await requireSession(runtime, conversation);
      return context.json(
        await runtime.unarchiveSession(conversation),
        200,
        NO_STORE,
      );
    },
  );
  app.all(SESSION_UNARCHIVE_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'POST'),
  );

  app.post(
    SESSION_TITLE_ROUTE_PATH,
    validate('application/json', (payload) => ({
      body: {
        select: payload.body,
        against: titleBodySchema,
      },
      sessionId: {
        select: payload.params.sessionId,
        against: sessionIdSchema,
      },
    })),
    async (context) => {
      const { body, sessionId } = context.var.input;
      const conversation = {
        chatId: sessionId,
        userId: context.get('userId'),
      };
      await requireSession(runtime, conversation);
      await runtime.setSessionTitle(conversation, body.title);
      return context.body(null, 204, NO_STORE);
    },
  );
  app.all(SESSION_TITLE_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'POST'),
  );

  app.post(
    SESSION_CANCEL_ROUTE_PATH,
    validate((payload) => ({
      sessionId: {
        select: payload.params.sessionId,
        against: sessionIdSchema,
      },
    })),
    async (context) => {
      const { sessionId } = context.var.input;
      const conversation = {
        chatId: sessionId,
        userId: context.get('userId'),
      };
      await requireSession(runtime, conversation);
      return cancelled(
        context,
        sessionId,
        await runtime.observe(conversation).cancel(),
      );
    },
  );
  app.all(SESSION_CANCEL_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'POST'),
  );

  const eventSources: OwnerEventSource[] = [
    async (userId, signal) => {
      const events = await runtime.subscribeConversationStatus(signal);
      return {
        async *[Symbol.asyncIterator]() {
          for await (const event of events) {
            if (event.type === 'reset') {
              yield event;
            } else if (event.conversation.userId !== userId) {
              continue;
            } else if (event.type === 'change') {
              yield {
                type: 'change',
                resource: 'conversation',
                id: event.conversation.chatId,
                status: event.status,
                ...(event.child ? { child: event.child } : {}),
              } satisfies ConversationOwnerEvent;
            } else if (event.type === 'titled') {
              yield {
                type: 'change',
                resource: 'conversation',
                id: event.conversation.chatId,
                title: event.title,
              } satisfies ConversationOwnerEvent;
            } else {
              yield {
                type: 'change',
                resource: 'conversation',
                id: event.conversation.chatId,
                lifecycle: event.type,
              } satisfies ConversationOwnerEvent;
            }
          }
        },
      };
    },
    ...contributions.flatMap(({ events }) => (events ? [events] : [])),
  ];

  app.get(EVENTS_ROUTE_PATH, (context) => {
    const userId = context.get('userId');
    const abort = new AbortController();
    const requestSignal = context.req.raw.signal;
    const abortRequest = () => abort.abort();
    requestSignal.addEventListener('abort', abortRequest, { once: true });
    const response = streamSSE(context, async (stream) => {
      stream.onAbort(abortRequest);
      const write = (event: OwnerEvent) =>
        stream.writeSSE({ data: JSON.stringify(event) });
      const heartbeat = setInterval(() => {
        void stream.write(': heartbeat\n\n');
      }, 15_000);
      try {
        const subscriptions = await Promise.all(
          eventSources.map((subscribe) => subscribe(userId, abort.signal)),
        );
        await write({ type: 'ready' });
        await Promise.all(
          subscriptions.map(async (events) => {
            for await (const event of events) {
              await write(event.type === 'reset' ? { type: 'ready' } : event);
            }
          }),
        );
      } catch (error) {
        if (!(Error.isError(error) && error.name === 'AbortError')) {
          throw error;
        }
      } finally {
        clearInterval(heartbeat);
        abort.abort();
        requestSignal.removeEventListener('abort', abortRequest);
      }
    });
    // streamSSE always writes cache-control: no-cache, so the stream's own response carries no-store.
    response.headers.set('cache-control', 'no-store');
    return response;
  });
  app.all(EVENTS_ROUTE_PATH, (context) => methodNotAllowed(context, 'GET'));

  app.get(
    SESSION_STREAM_ROUTE_PATH,
    validate((payload) => ({
      sessionId: {
        select: payload.params.sessionId,
        against: sessionIdSchema,
      },
    })),
    async (context) => {
      const { sessionId } = context.var.input;
      const conversation = {
        chatId: sessionId,
        userId: context.get('userId'),
      };
      await requireSession(runtime, conversation);
      const stream = await runtime.observe(conversation).resume();
      if (!stream) {
        throw new HTTPException(404, {
          message: 'Session stream not found',
          cause: {
            code: 'zukhruf/session-stream-not-found',
            detail: `No durable stream exists for session ${sessionId}`,
          },
        });
      }

      return createUIMessageStreamResponse({
        headers: NO_STORE,
        stream,
      });
    },
  );
  app.all(SESSION_STREAM_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'GET'),
  );

  for (const { authenticatedRoutes } of contributions) {
    if (authenticatedRoutes) app.route('/', authenticatedRoutes);
  }

  return app;
}

function accepted<Env extends HttpEnv>(
  context: Context<Env>,
  sessionId: string,
  turnId: string,
) {
  return context.json({ ok: true, sessionId, turnId }, 202, {
    ...NO_STORE,
    [ZUKHRUF_SESSION_ID_HEADER]: sessionId,
    [ZUKHRUF_TURN_ID_HEADER]: turnId,
  });
}

/**
 * 204 once the turn has exited; 202 while it is still stopping at the end
 * of the wait, pointing at the session, whose status goes idle when it exits.
 */
function cancelled<Env extends HttpEnv>(
  context: Context<Env>,
  sessionId: string,
  cancellation: TurnCancellation,
) {
  if (cancellation.state === 'exited') return context.body(null, 204, NO_STORE);
  return context.json({ sessionId, turnId: cancellation.turnId }, 202, {
    ...NO_STORE,
    location: `${mountPath(context)}/session/${sessionId}`,
  });
}

async function validateTurnMessage(
  value: unknown,
): Promise<Parameters<HttpRuntime['enqueue']>[1]['message']> {
  const result = await safeValidateUIMessages({ messages: [value] });
  if (!result.success)
    throw new HTTPException(400, {
      message: 'Invalid message',
      cause: { code: 'api/validation-failed', detail: result.error.message },
    });
  const message = result.data[0];
  if (!isTurnMessage(message))
    throw new HTTPException(400, {
      message: 'Invalid message',
      cause: {
        code: 'api/validation-failed',
        detail: 'System messages are not accepted',
      },
    });
  return message;
}

/**
 * A turn is stored as jsonb (the queue job, then the message), and Postgres
 * refuses U+0000 (22P05) and a lone UTF-16 surrogate (22P02) in any string of
 * it, so such a turn is a 400 before any write, not a 500 after one (#5942).
 */
function holdsUnstorableString(value: unknown): boolean {
  if (typeof value === 'string')
    return value.includes('\0') || !value.isWellFormed();
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(
    ([key, item]) => holdsUnstorableString(key) || holdsUnstorableString(item),
  );
}

async function validateTurnRequest(
  body: z.infer<typeof turnBodySchema>,
): Promise<Parameters<HttpRuntime['enqueue']>[1]> {
  if (holdsUnstorableString(body))
    throw new HTTPException(400, {
      message: 'Invalid message',
      cause: {
        code: 'api/validation-failed',
        detail: 'Text must not hold U+0000 or a lone surrogate',
      },
    });
  const message = await validateTurnMessage(body.message);
  const tools = body.tools === undefined ? {} : { tools: body.tools };
  const elements =
    body.elements === undefined ? {} : { elements: body.elements };
  if (message.role === 'assistant') {
    if (body.trigger === 'regenerate-message') {
      throw new HTTPException(400, {
        message: 'Invalid message',
        cause: {
          code: 'api/validation-failed',
          detail:
            'Regeneration requires the user message preceding the assistant response',
        },
      });
    }
    return { message, trigger: 'submit-message', ...tools, ...elements };
  }
  return { message, trigger: body.trigger, ...tools, ...elements };
}

function isTurnMessage(
  message: UIMessage,
): message is Parameters<HttpRuntime['enqueue']>[1]['message'] {
  return message.role === 'user' || message.role === 'assistant';
}

async function requireSession(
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

function methodNotAllowed(context: Context<HttpEnv>, allow: string): never {
  context.header('Allow', allow);
  throw new HTTPException(405, {
    message: 'Method not allowed',
    cause: {
      code: 'api/method-not-allowed',
      detail: `This endpoint only accepts ${allow} requests`,
    },
  });
}
