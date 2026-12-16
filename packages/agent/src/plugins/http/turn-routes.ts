import { validate } from '@sdk-it/hono/runtime';
import {
  type JSONSchema7,
  type UIMessage,
  createUIMessageStreamResponse,
  safeValidateUIMessages,
} from 'ai';
import { type Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import z from 'zod';

import { elementsSchema } from '@deepagents/elements';
import { agentTurnIdSchema } from '@deepagents/sessions';

import type { TurnCancellation } from '../../runtime/agent-runtime.ts';
import {
  type HttpEnv,
  type HttpRuntime,
  NO_STORE,
  SESSION_ROUTE_PATH,
  methodNotAllowed,
  mountPath,
  requireSession,
  sessionIdSchema,
} from './shared.ts';

const SESSION_CANCEL_ROUTE_PATH = '/session/:sessionId/cancel';
const SESSION_STREAM_ROUTE_PATH = '/session/:sessionId/stream';
const SESSION_TURN_ROUTE_PATH = '/session/:sessionId/turn/:turnId';
const SESSION_TURN_CANCEL_ROUTE_PATH =
  '/session/:sessionId/turn/:turnId/cancel';
export const ZUKHRUF_SESSION_ID_HEADER = 'x-zukhruf-session-id';
export const ZUKHRUF_TURN_ID_HEADER = 'x-zukhruf-turn-id';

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
const turnBodySchema = z.strictObject({
  sessionId: sessionIdSchema,
  message: z.unknown(),
  trigger: z.enum(['submit-message', 'regenerate-message']),
  tools: clientToolsSchema,
  elements: elementsSchema,
});

/** `GET` and `POST /session/:sessionId` share their path with the session routes, so `http()` answers that path's other methods. */
export function turnRoutes(runtime: HttpRuntime) {
  const app = new Hono<HttpEnv>();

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
