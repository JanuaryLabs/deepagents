import { validate } from '@sdk-it/hono/runtime';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import z from 'zod';

import {
  type ChildProgress,
  type ConversationStatus,
} from '@deepagents/sessions';

import {
  type HttpEnv,
  type HttpRuntime,
  NO_STORE,
  SESSION_ROUTE_PATH,
  methodNotAllowed,
  requireSession,
  sessionIdSchema,
} from './shared.ts';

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

const SESSION_ARCHIVE_ROUTE_PATH = '/session/:sessionId/archive';
const SESSION_UNARCHIVE_ROUTE_PATH = '/session/:sessionId/unarchive';
const SESSION_TITLE_ROUTE_PATH = '/session/:sessionId/title';
export const EVENTS_ROUTE_PATH = '/events';
export const HISTORY_ROUTE_PATH = '/history';

const titleBodySchema = z.strictObject({ title: z.string() });

/** `DELETE /session/:sessionId` shares its path with the turn routes, so `http()` answers that path's other methods. */
export function sessionRoutes(
  runtime: HttpRuntime,
  contributedEvents: readonly OwnerEventSource[],
) {
  const app = new Hono<HttpEnv>();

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
    ...contributedEvents,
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

  return app;
}
