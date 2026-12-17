import { validate } from '@sdk-it/hono/runtime';
import { type UIMessage, createUIMessageStreamResponse } from 'ai';
import type { RouteHandlerArgs } from 'eve/channels';
import type { AuthResult } from 'eve/channels/auth';
import type { SessionStreamEvent } from 'eve/client';
import type { Delivery, Session } from 'eve/sessions';
import { type Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

import {
  ConversationArchivedError,
  type ConversationId,
  ConversationNotFoundError,
  TurnNotFoundError,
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
  turnActivity,
} from '../mirror/index.ts';
import { regenerate } from '../regenerate/index.ts';
import {
  type ChannelEnv,
  type ChannelHost,
  NO_STORE,
  callerConversation,
  methodNotAllowed,
  ownSession,
  ownedBy,
} from './channel-host.ts';
import { DeliveryStartedNoTurnError } from './delivery-started-no-turn-error.ts';
import { MessageIdReusedError } from './message-id-reused-error.ts';
import { SESSION_ROUTE_PATH } from './session-routes.ts';
import { StaleTurnError } from './stale-turn-error.ts';
import {
  type TurnRequest,
  messageDigest,
  messageParts,
  turnRequest,
} from './turn-request.ts';
import { toUIMessageStream } from './ui-message-stream.ts';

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
    const conversation = callerConversation(context.var.auth, sessionId);
    const mirror = await host.mirror();
    await ownSession(mirror, context.env.args, conversation);
    const read = await mirror.read(conversation);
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
      const signal = context.req.raw.signal;
      const request = await turnRequest(body);
      const mirror = await host.mirror();
      const known = await registered(mirror, conversation);
      const mirrored =
        known === undefined
          ? await started(context.env.args, mirror, conversation, auth, request)
          : await ownedBy(context.env.args, conversation, known);
      const session = context.env.args.attachSession(mirrored.sessionId);
      const eveTurn =
        request.kind === 'message'
          ? await messageTurn({
              host,
              mirror,
              session,
              conversation,
              message: request.message,
              auth,
              signal,
            })
          : await consumingTurn(
              await host.serialized(mirrored.sessionId, async () => {
                // Under the lock the archive route takes too, so no turn
                // starts once an archive has answered.
                await refuseArchived(mirror, conversation);
                switch (request.kind) {
                  case 'regenerate':
                    return regenerate({
                      marks: host.marks,
                      mirror,
                      conversation,
                      send: (message) => session.send(message, { auth }),
                    });
                  case 'answers': {
                    // A predicting check: eve takes a stale answer as a new
                    // message and runs a turn for it, so trying it is not
                    // harmless.
                    const current = await currentWindow(session, mirrored);
                    if (
                      current === undefined ||
                      agentTurnId(
                        conversation,
                        mirrored.sessionId,
                        current.turnId,
                      ) !== request.turnId
                    ) {
                      throw new StaleTurnError(request.turnId);
                    }
                    return session.respond(request.answers, { auth });
                  }
                }
              }),
              signal,
            );
      const turnId = agentTurnId(conversation, mirrored.sessionId, eveTurn);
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
    await ownSession(mirror, context.env.args, conversation);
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
    const mirrored = await ownSession(mirror, context.env.args, conversation);
    const session = context.env.args.attachSession(mirrored.sessionId);
    return cancelled(
      context,
      sessionId,
      turnId,
      await session.cancel({
        turnId: await eveTurnId(
          mirror,
          session,
          mirrored,
          conversation,
          turnId,
        ),
        auth: context.var.auth,
      }),
    );
  });
  app.all(SESSION_TURN_CANCEL_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'POST'),
  );

  app.post(SESSION_CANCEL_ROUTE_PATH, sessionParams, async (context) => {
    const { sessionId } = context.var.input;
    const conversation = callerConversation(context.var.auth, sessionId);
    const mirror = await host.mirror();
    const { sessionId: eveSessionId, latest } = await ownSession(
      mirror,
      context.env.args,
      conversation,
    );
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
    const mirrored = await ownSession(mirror, context.env.args, conversation);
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
 * first send (ADR 0006) under the agent's own name; only a person's message
 * starts one. A chat id the mirror holds for another user, or deleted, is
 * refused as absent; when the mirror refuses the registration, the session
 * eve made for it is ended.
 */
async function started(
  args: RouteHandlerArgs,
  mirror: SessionMirror,
  conversation: ConversationId,
  auth: AuthResult,
  request: TurnRequest,
): Promise<MirroredSession> {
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
  const { session, created } = await args
    .from(address(conversation))
    .create({ auth });
  const agentName = (await args.describe()).name;
  try {
    await mirror.register({ sessionId: session.id, conversation, agentName });
  } catch (error) {
    // A deleted chat id is refused too, so its new session is not left open.
    if (created) await session.end({ auth });
    if (isUniqueViolation(error)) {
      throw new ConversationNotFoundError(conversation.chatId);
    }
    throw error;
  }
  return { sessionId: session.id, agentName };
}

/** Postgres' `unique_violation`: the mirror's registry already holds the chat id for another conversation. */
function isUniqueViolation(error: unknown): boolean {
  return Error.isError(error) && 'code' in error && error.code === '23505';
}

/**
 * eve's id of the turn that took the delivery in: `delivery.consumed` names
 * it, on an idle session 5-150 ms after the send. Throws
 * `DeliveryStartedNoTurnError` when eve settles the delivery without one.
 */
async function consumingTurn(
  delivery: Delivery,
  signal: AbortSignal,
): Promise<string> {
  return deliveryTurn(
    delivery.stream({ signal }),
    delivery.sessionId,
    delivery.deliveryId,
  );
}

/** The turn that took in delivery `deliveryId`, read from `events`, which cover it. */
async function deliveryTurn(
  events: AsyncIterable<SessionStreamEvent>,
  sessionId: string,
  deliveryId: string,
): Promise<string> {
  for await (const event of events) {
    if (
      event.type === 'delivery.consumed' &&
      event.data.deliveryId === deliveryId
    ) {
      return event.data.turnId;
    }
    if (
      event.type === 'delivery.settled' &&
      event.data.deliveryId === deliveryId
    ) {
      if (event.data.turnId !== undefined) return event.data.turnId;
      throw new DeliveryStartedNoTurnError(
        sessionId,
        deliveryId,
        event.data.outcome,
      );
    }
  }
  throw new DeliveryStartedNoTurnError(sessionId, deliveryId, 'unread');
}

/** Throws `ConversationArchivedError` for an archived conversation, `ConversationNotFoundError` for a deleted one. */
async function refuseArchived(
  mirror: SessionMirror,
  conversation: ConversationId,
): Promise<MirroredSession> {
  const current = await mirror.session(conversation);
  if (current.archivedAt !== undefined) {
    throw new ConversationArchivedError(conversation.chatId);
  }
  return current;
}

/** What the session lock decided for a person's message. */
type MessageOutcome =
  | { readonly kind: 'sent'; readonly turnId: string }
  | { readonly kind: 'resent'; readonly deliveryId: string }
  | { readonly kind: 'answered'; readonly turnId: string }
  | { readonly kind: 'busy'; readonly from: number };

/**
 * eve's turn for a person's message, sent once per message id as today's
 * engine admits it:
 *
 * - an id the conversation already sent answers with its turn, and with
 *   other content throws `MessageIdReusedError`, sending nothing;
 * - a message waits in the channel, not in eve, while a turn runs, and is
 *   sent once the session is idle, unless the conversation was archived
 *   meanwhile (`ConversationArchivedError`): eve would run a message it
 *   holds once the archive's cancel ends the running turn, and a held
 *   message cannot be withdrawn.
 *
 * The send waits under the session lock until eve consumes it, which an
 * idle session does at once, so the next message sees its turn running.
 */
async function messageTurn(options: {
  readonly host: ChannelHost;
  readonly mirror: SessionMirror;
  readonly session: Session;
  readonly conversation: ConversationId;
  readonly message: UIMessage;
  readonly auth: AuthResult;
  readonly signal: AbortSignal;
}): Promise<string> {
  const { host, mirror, session, conversation, message, signal } = options;
  const digest = messageDigest(message);
  for (;;) {
    const outcome = await host.serialized(
      session.id,
      async (): Promise<MessageOutcome> => {
        const current = await refuseArchived(mirror, conversation);
        const admitted = await mirror.message(conversation, message.id);
        if (admitted !== undefined) {
          if (admitted.digest !== digest) {
            throw new MessageIdReusedError(conversation.chatId, message.id);
          }
          return admitted.turnId === undefined
            ? { kind: 'resent', deliveryId: admitted.deliveryId }
            : { kind: 'answered', turnId: admitted.turnId };
        }
        const now = await activity(session, current.latest?.line ?? 0);
        if (now.running) return { kind: 'busy', from: now.next };
        const delivery = await session.send(await messageParts(message), {
          auth: options.auth,
          idempotencyKey: message.id,
        });
        await mirror.admit(conversation, {
          messageId: message.id,
          digest,
          deliveryId: delivery.deliveryId,
        });
        const turnId = await consumingTurn(delivery, signal);
        await mirror.consumed(conversation, message.id, turnId);
        return { kind: 'sent', turnId };
      },
    );
    switch (outcome.kind) {
      case 'sent':
      case 'answered':
        return outcome.turnId;
      case 'resent': {
        // Only a send cut short before it saw its turn leaves none: find it
        // in the whole stream.
        const turnId = await deliveryTurn(
          session.stream({ startIndex: 0, signal }),
          session.id,
          outcome.deliveryId,
        );
        await mirror.consumed(conversation, message.id, turnId);
        return turnId;
      }
      case 'busy':
        await settledFrom(session, outcome.from, signal);
    }
  }
}

/** Whether a turn of the session runs at its stream's tail, read from line `from`, and the line after the tail. */
async function activity(
  session: Session,
  from: number,
): Promise<{ readonly running: boolean; readonly next: number }> {
  let running = false;
  let next = from;
  for await (const event of session.stream({
    startIndex: from,
    follow: false,
  })) {
    const kind = turnActivity(event)?.kind;
    if (kind !== undefined) running = kind === 'running';
    next = event.meta.next ?? event.meta.position.line + 1;
  }
  return { running, next };
}

/** Resolves once a whole line from line `from` on leaves the session's running turn paused or settled. */
async function settledFrom(
  session: Session,
  from: number,
  signal: AbortSignal,
): Promise<void> {
  let running = true;
  for await (const event of session.stream({ startIndex: from, signal })) {
    const kind = turnActivity(event)?.kind;
    if (kind !== undefined) running = kind === 'running';
    if (!running && event.meta.endOfLine !== false) return;
  }
  signal.throwIfAborted();
}

/**
 * eve's id of one of our turn ids: the mirror's, else that of a turn eve has
 * started and the mirror not recorded yet, as just after the 202 that named
 * it. Throws `TurnNotFoundError` for a turn neither holds.
 */
async function eveTurnId(
  mirror: SessionMirror,
  session: Session,
  mirrored: MirroredSession,
  conversation: ConversationId,
  turnId: string,
): Promise<string> {
  try {
    return (await mirror.turn(conversation, turnId)).turnId;
  } catch (error) {
    if (!(error instanceof TurnNotFoundError)) throw error;
    const startIndex = mirrored.latest?.line ?? 0;
    for await (const event of session.stream({ startIndex, follow: false })) {
      if (
        event.type === 'turn.started' &&
        agentTurnId(conversation, mirrored.sessionId, event.data.turnId) ===
          turnId
      ) {
        return event.data.turnId;
      }
    }
    throw error;
  }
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
