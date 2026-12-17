import { validate } from '@sdk-it/hono/runtime';
import { SessionNotActiveError } from 'eve/sessions';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';

import {
  type ConversationOwnerEvent,
  type ConversationStatusEvent,
  type OwnerEvent,
  historyArchivedSchema,
  sessionIdSchema,
  titleBodySchema,
} from '@deepagents/sessions';

import {
  type ChannelEnv,
  type ChannelHost,
  NO_STORE,
  callerConversation,
  methodNotAllowed,
  ownSession,
} from './channel-host.ts';

export const SESSION_ROUTE_PATH = '/session/:sessionId';
export const SESSION_ARCHIVE_ROUTE_PATH = '/session/:sessionId/archive';
export const SESSION_UNARCHIVE_ROUTE_PATH = '/session/:sessionId/unarchive';
export const SESSION_TITLE_ROUTE_PATH = '/session/:sessionId/title';
export const EVENTS_ROUTE_PATH = '/events';
export const HISTORY_ROUTE_PATH = '/history';

const HEARTBEAT_MS = 15_000;

const sessionParams = validate((payload) => ({
  sessionId: { select: payload.params.sessionId, against: sessionIdSchema },
}));

/**
 * The session routes over the mirror's registry and feed (ADR 0008):
 * `GET /history`, archive, unarchive, title, `DELETE /session/:sessionId` and
 * the owner feed `GET /events`. `DELETE` shares its path with the turn
 * routes, so the channel answers that path's other methods.
 */
export function sessionRoutes(host: ChannelHost) {
  const app = new Hono<ChannelEnv>();

  app.get(
    HISTORY_ROUTE_PATH,
    validate((payload) => ({
      archived: {
        select: payload.query.archived,
        against: historyArchivedSchema,
      },
    })),
    async (context) => {
      const mirror = await host.mirror();
      return context.json(
        await mirror.history(context.var.auth.principalId, {
          archived: context.var.input.archived === 'true',
          agentName: (await context.env.args.describe()).name,
        }),
        200,
        NO_STORE,
      );
    },
  );
  app.all(HISTORY_ROUTE_PATH, (context) => methodNotAllowed(context, 'GET'));

  app.delete(SESSION_ROUTE_PATH, sessionParams, async (context) => {
    const conversation = callerConversation(
      context.var.auth,
      context.var.input.sessionId,
    );
    const mirror = await host.mirror();
    const { sessionId } = await ownSession(
      mirror,
      context.env.args,
      conversation,
    );
    // Each part is safe to repeat, so a DELETE cut short between them
    // finishes on its retry: eve's session ends first, which stops its
    // running turn, then our copy goes and the chat id is refused.
    await host.serialized(sessionId, async () => {
      try {
        await context.env.args
          .attachSession(sessionId)
          .end({ auth: context.var.auth, reason: 'deleted' });
      } catch (error) {
        if (!(error instanceof SessionNotActiveError)) throw error;
      }
      await mirror.delete(conversation);
    });
    return context.body(null, 204, NO_STORE);
  });

  app.post(SESSION_ARCHIVE_ROUTE_PATH, sessionParams, async (context) => {
    const conversation = callerConversation(
      context.var.auth,
      context.var.input.sessionId,
    );
    const mirror = await host.mirror();
    const { sessionId } = await ownSession(
      mirror,
      context.env.args,
      conversation,
    );
    // Under the lock a send takes, so no turn starts once the archive answers.
    await host.serialized(sessionId, async () => {
      await mirror.archive(conversation);
      await context.env.args
        .attachSession(sessionId)
        .cancel({ auth: context.var.auth });
    });
    return context.body(null, 204, NO_STORE);
  });
  app.all(SESSION_ARCHIVE_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'POST'),
  );

  app.post(SESSION_UNARCHIVE_ROUTE_PATH, sessionParams, async (context) => {
    const conversation = callerConversation(
      context.var.auth,
      context.var.input.sessionId,
    );
    const mirror = await host.mirror();
    await ownSession(mirror, context.env.args, conversation);
    return context.json(await mirror.unarchive(conversation), 200, NO_STORE);
  });
  app.all(SESSION_UNARCHIVE_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'POST'),
  );

  app.post(
    SESSION_TITLE_ROUTE_PATH,
    validate('application/json', (payload) => ({
      body: { select: payload.body, against: titleBodySchema },
      sessionId: { select: payload.params.sessionId, against: sessionIdSchema },
    })),
    async (context) => {
      const { body, sessionId } = context.var.input;
      const conversation = callerConversation(context.var.auth, sessionId);
      const mirror = await host.mirror();
      await ownSession(mirror, context.env.args, conversation);
      await mirror.rename(conversation, body.title);
      return context.body(null, 204, NO_STORE);
    },
  );
  app.all(SESSION_TITLE_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'POST'),
  );

  app.get(EVENTS_ROUTE_PATH, (context) => {
    const userId = context.var.auth.principalId;
    const signal = context.req.raw.signal;
    const response = streamSSE(context, async (stream) => {
      const stop = new AbortController();
      stream.onAbort(() => stop.abort());
      const heartbeat = setInterval(() => {
        void stream.write(': heartbeat\n\n');
      }, HEARTBEAT_MS);
      try {
        const mirror = await host.mirror();
        // Resolves once it listens, so every change after `ready` is fed.
        const feed = await mirror.subscribe(
          AbortSignal.any([signal, stop.signal]),
        );
        await stream.writeSSE({ data: JSON.stringify({ type: 'ready' }) });
        for await (const event of feed) {
          const owned = ownerEvent(event, userId);
          if (owned !== undefined) {
            await stream.writeSSE({ data: JSON.stringify(owned) });
          }
        }
      } catch (error) {
        if (!(Error.isError(error) && error.name === 'AbortError')) throw error;
      } finally {
        clearInterval(heartbeat);
        stop.abort();
      }
    });
    // streamSSE always writes cache-control: no-cache, so the stream's own response carries no-store.
    response.headers.set('cache-control', 'no-store');
    return response;
  });
  app.all(EVENTS_ROUTE_PATH, (context) => methodNotAllowed(context, 'GET'));

  return app;
}

/**
 * The owner event of a feed row for `userId`, or `undefined` for another
 * user's conversation. Copy of the old engine's mapping in
 * packages/agent/src/plugins/http/session-routes.ts, which this package may
 * not import (ADR 0001); the mirror's feed holds no `reset`. Strike 2: both
 * stay, and the copy ends only by extraction at a third consumer; mirror a fix
 * in both until then.
 */
function ownerEvent(
  event: ConversationStatusEvent,
  userId: string,
): OwnerEvent | undefined {
  if (event.type === 'reset' || event.conversation.userId !== userId) {
    return undefined;
  }
  const id = event.conversation.chatId;
  switch (event.type) {
    case 'change':
      return {
        type: 'change',
        resource: 'conversation',
        id,
        status: event.status,
        ...(event.child ? { child: event.child } : {}),
      } satisfies ConversationOwnerEvent;
    case 'titled':
      return {
        type: 'change',
        resource: 'conversation',
        id,
        title: event.title,
      } satisfies ConversationOwnerEvent;
    default:
      return {
        type: 'change',
        resource: 'conversation',
        id,
        lifecycle: event.type,
      } satisfies ConversationOwnerEvent;
  }
}
