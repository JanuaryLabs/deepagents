import { validate } from '@sdk-it/hono/runtime';
import { createUIMessageStreamResponse } from 'ai';
import type { RouteHandlerArgs } from 'eve/channels';
import type { AuthResult } from 'eve/channels/auth';
import type { Delivery, Session } from 'eve/sessions';
import { type Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

import {
  type ConversationId,
  ConversationNotFoundError,
  ZUKHRUF_SESSION_ID_HEADER,
  ZUKHRUF_TURN_ID_HEADER,
  agentTurnIdSchema,
  sessionIdSchema,
  turnBodySchema,
} from '@deepagents/sessions';

import {
  type MirroredSession,
  type SessionMirror,
  agentTurnId,
} from '../mirror/index.ts';
import { regenerate } from '../regenerate/index.ts';
import {
  type ChannelEnv,
  type ChannelHost,
  NO_STORE,
  methodNotAllowed,
} from './channel-host.ts';
import { DeliveryStartedNoTurnError } from './delivery-started-no-turn-error.ts';
import { messageParts, turnRequest } from './turn-request.ts';
import { toUIMessageStream } from './ui-message-stream.ts';

const SESSION_ROUTE_PATH = '/session/:sessionId';
const SESSION_CANCEL_ROUTE_PATH = '/session/:sessionId/cancel';
const SESSION_STREAM_ROUTE_PATH = '/session/:sessionId/stream';
const SESSION_TURN_ROUTE_PATH = '/session/:sessionId/turn/:turnId';
const SESSION_TURN_CANCEL_ROUTE_PATH =
  '/session/:sessionId/turn/:turnId/cancel';

/** How long a cancel waits for eve to settle it before it answers 202. */
const CANCEL_WAIT_MS = 10_000;

const sessionParams = validate((payload) => ({
  sessionId: { select: payload.params.sessionId, against: sessionIdSchema },
}));
const turnParams = validate((payload) => ({
  sessionId: { select: payload.params.sessionId, against: sessionIdSchema },
  turnId: { select: payload.params.turnId, against: agentTurnIdSchema },
}));

/** The conversation's channel address: one user's chat id never reaches another user's session. */
function address(conversation: ConversationId): string {
  return JSON.stringify([conversation.userId, conversation.chatId]);
}

function callerConversation(
  auth: AuthResult,
  sessionId: string,
): ConversationId {
  return { chatId: sessionId, userId: auth.principalId };
}

/** The mirrored session of a conversation its caller owns; `undefined` when the mirror has none for the caller. */
async function registered(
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

export function turnRoutes(host: ChannelHost) {
  const app = new Hono<ChannelEnv>();

  app.get(SESSION_ROUTE_PATH, sessionParams, async (context) => {
    const { sessionId } = context.var.input;
    const mirror = await host.mirror();
    const read = await mirror.read(
      callerConversation(context.var.auth, sessionId),
    );
    return context.json({ sessionId, ...read }, 200, NO_STORE);
  });

  app.post(
    SESSION_ROUTE_PATH,
    validate('application/json', (payload) => ({
      body: { select: payload.body, against: turnBodySchema },
      sessionId: { select: payload.params.sessionId, against: sessionIdSchema },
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
      const conversation = callerConversation(context.var.auth, sessionId);
      const auth = context.var.auth;
      const request = await turnRequest(body);
      const mirror = await host.mirror();
      let known = await registered(mirror, conversation);
      if (known === undefined) {
        if (request.kind !== 'message' || request.message.role !== 'user') {
          throw new HTTPException(400, {
            message: 'Invalid message',
            cause: {
              code: 'api/validation-failed',
              detail:
                request.kind === 'regenerate'
                  ? 'A new session cannot regenerate a response'
                  : 'A new session must start with a user message',
            },
          });
        }
        known = await started(context.env.args, mirror, conversation, auth);
      }
      const session = context.env.args.attachSession(known.sessionId);
      const delivery = await host.serialized(known.sessionId, async () => {
        switch (request.kind) {
          case 'regenerate':
            return regenerate({
              marks: host.marks,
              mirror,
              conversation,
              send: (message) => session.send(message, { auth }),
            });
          case 'answers':
            return session.respond(request.answers, { auth });
          case 'message':
            return session.send(await messageParts(request.message), {
              auth,
              idempotencyKey: request.message.id,
            });
        }
      });
      const turnId = agentTurnId(
        conversation,
        known.sessionId,
        await consumingTurn(delivery, context.req.raw.signal),
      );
      return context.json({ ok: true, sessionId, turnId }, 202, {
        ...NO_STORE,
        [ZUKHRUF_SESSION_ID_HEADER]: sessionId,
        [ZUKHRUF_TURN_ID_HEADER]: turnId,
      });
    },
  );

  app.get(SESSION_TURN_ROUTE_PATH, turnParams, async (context) => {
    const { sessionId, turnId } = context.var.input;
    const conversation = callerConversation(context.var.auth, sessionId);
    const mirror = await host.mirror();
    const { status } = await mirror.turn(conversation, turnId);
    const error =
      status === 'failed'
        ? (await mirror.read(conversation)).turns.find(
            (each) => each.turnId === turnId,
          )?.error
        : undefined;
    return context.json(
      { sessionId, turnId, status, ...(error === undefined ? {} : { error }) },
      200,
      NO_STORE,
    );
  });
  app.all(SESSION_TURN_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'GET'),
  );

  app.post(SESSION_TURN_CANCEL_ROUTE_PATH, turnParams, async (context) => {
    const { sessionId, turnId } = context.var.input;
    const conversation = callerConversation(context.var.auth, sessionId);
    const mirror = await host.mirror();
    const { sessionId: eveSessionId } = await mirror.session(conversation);
    const turn = await mirror.turn(conversation, turnId);
    return cancelled(
      context,
      sessionId,
      turnId,
      await context.env.args
        .attachSession(eveSessionId)
        .cancel({ turnId: turn.turnId, auth: context.var.auth }),
    );
  });
  app.all(SESSION_TURN_CANCEL_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'POST'),
  );

  app.post(SESSION_CANCEL_ROUTE_PATH, sessionParams, async (context) => {
    const { sessionId } = context.var.input;
    const conversation = callerConversation(context.var.auth, sessionId);
    const mirror = await host.mirror();
    const { sessionId: eveSessionId, latest } =
      await mirror.session(conversation);
    return cancelled(
      context,
      sessionId,
      latest?.agentTurnId,
      await context.env.args
        .attachSession(eveSessionId)
        .cancel({ auth: context.var.auth }),
    );
  });
  app.all(SESSION_CANCEL_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'POST'),
  );

  app.get(SESSION_STREAM_ROUTE_PATH, sessionParams, async (context) => {
    const { sessionId } = context.var.input;
    const conversation = callerConversation(context.var.auth, sessionId);
    const mirror = await host.mirror();
    const mirrored = await mirror.session(conversation);
    const session = context.env.args.attachSession(mirrored.sessionId);
    const current = await currentWindow(session, mirrored);
    if (current === undefined) {
      throw new HTTPException(404, {
        message: 'Session stream not found',
        cause: {
          code: 'zukhruf/session-stream-not-found',
          detail: `No durable stream exists for session ${sessionId}`,
        },
      });
    }
    const signal = context.req.raw.signal;
    return createUIMessageStreamResponse({
      headers: NO_STORE,
      stream: toUIMessageStream(
        fromWindow(
          session.stream({ startIndex: current.line, signal }),
          current.start,
        ),
        {
          messageId: agentTurnId(
            conversation,
            mirrored.sessionId,
            current.turnId,
          ),
        },
      ),
    });
  });
  app.all(SESSION_STREAM_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'GET'),
  );

  return app;
}

/**
 * A new conversation's eve session, registered in the mirror before its
 * first send (ADR 0006) under the agent's own name. A chat id the mirror
 * holds for another user is refused as absent, and the session eve made for
 * it is ended.
 */
async function started(
  args: RouteHandlerArgs,
  mirror: SessionMirror,
  conversation: ConversationId,
  auth: AuthResult,
): Promise<MirroredSession> {
  const { session, created } = await args
    .from(address(conversation))
    .create({ auth });
  try {
    await mirror.register({
      sessionId: session.id,
      conversation,
      agentName: (await args.describe()).name,
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    if (created) await session.end({ auth });
    throw new ConversationNotFoundError(conversation.chatId);
  }
  return { sessionId: session.id };
}

/** Postgres' `unique_violation`: the mirror's registry already holds the chat id for another conversation. */
function isUniqueViolation(error: unknown): boolean {
  return Error.isError(error) && 'code' in error && error.code === '23505';
}

/**
 * eve's id of the turn that took the delivery in: `delivery.consumed` names
 * it, on an idle session 5-150 ms after the send and behind a running turn
 * once that turn settles. Throws `DeliveryStartedNoTurnError` when eve
 * settles the delivery without one.
 */
async function consumingTurn(delivery: Delivery, signal: AbortSignal) {
  for await (const event of delivery.stream({ signal })) {
    if (
      event.type === 'delivery.consumed' &&
      event.data.deliveryId === delivery.deliveryId
    ) {
      return event.data.turnId;
    }
    if (
      event.type === 'delivery.settled' &&
      event.data.deliveryId === delivery.deliveryId
    ) {
      if (event.data.turnId !== undefined) return event.data.turnId;
      throw new DeliveryStartedNoTurnError(
        delivery.sessionId,
        delivery.deliveryId,
        event.data.outcome,
      );
    }
  }
  throw new DeliveryStartedNoTurnError(
    delivery.sessionId,
    delivery.deliveryId,
    'unread',
  );
}

/**
 * 204 once eve settled the cancel; 202 while it is still stopping at the end
 * of the wait, pointing at the session, whose status goes idle when it exits.
 */
async function cancelled<Env extends ChannelEnv>(
  context: Context<Env>,
  sessionId: string,
  turnId: string | undefined,
  delivery: Delivery,
) {
  try {
    await delivery.result({ signal: AbortSignal.timeout(CANCEL_WAIT_MS) });
    return context.body(null, 204, NO_STORE);
  } catch (error) {
    if (!(Error.isError(error) && error.name === 'TimeoutError')) throw error;
    return context.json({ sessionId, turnId }, 202, {
      ...NO_STORE,
      location: `/session/${sessionId}`,
    });
  }
}

/** Where the current window of a session's stream starts: the last delivery's admission, and the turn that took it in. */
interface StreamWindow {
  readonly line: number;
  readonly start:
    { readonly deliveryId: string } | { readonly turnStarted: string };
  readonly turnId: string;
}

/**
 * The window a reader of the session's stream follows: from the last
 * delivery eve admitted at or after the mirror's latest turn (an answer to
 * that turn's approval, or the next message), else that turn's start. It
 * reads eve rather than the mirror alone, which can lag a turn eve has just
 * started. `undefined` when the session has run no turn.
 */
async function currentWindow(
  session: Session,
  mirrored: MirroredSession,
): Promise<StreamWindow | undefined> {
  const startIndex = mirrored.latest?.line ?? 0;
  let admitted: { line: number; deliveryId: string } | undefined;
  const consumed = new Map<string, string>();
  for await (const event of session.stream({ startIndex, follow: false })) {
    if (event.type === 'delivery.admitted') {
      admitted = {
        line: event.meta.position.line,
        deliveryId: event.data.deliveryId,
      };
    }
    if (event.type === 'delivery.consumed') {
      consumed.set(event.data.deliveryId, event.data.turnId);
    }
  }
  const turnId =
    admitted === undefined ? undefined : consumed.get(admitted.deliveryId);
  if (admitted !== undefined && turnId !== undefined) {
    return {
      line: admitted.line,
      start: { deliveryId: admitted.deliveryId },
      turnId,
    };
  }
  const latest = mirrored.latest;
  if (latest === undefined) return undefined;
  return {
    line: latest.line,
    start: { turnStarted: latest.turnId },
    turnId: latest.turnId,
  };
}

/** The session's events from the window's first one on, so a turn that settled earlier on the same line does not end the stream. */
async function* fromWindow(
  events: ReturnType<Session['stream']>,
  start: StreamWindow['start'],
) {
  let open = false;
  for await (const event of events) {
    open ||=
      'deliveryId' in start
        ? event.type === 'delivery.admitted' &&
          event.data.deliveryId === start.deliveryId
        : event.type === 'turn.started' &&
          event.data.turnId === start.turnStarted;
    if (open) yield event;
  }
}
