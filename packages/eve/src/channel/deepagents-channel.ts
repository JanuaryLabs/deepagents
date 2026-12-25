import { PostgresDatabase } from '@zukhruf/database/postgres';
import { Mutex } from '@zukhruf/mutex';
import { PostgresStore } from '@zukhruf/mutex/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import {
  type Channel,
  DELETE,
  GET,
  HEAD,
  PATCH,
  POST,
  PUT,
  type RouteHandlerArgs,
  defineChannel,
} from 'eve/channels';
import { type AuthFn, routeAuth } from 'eve/channels/auth';
import type { AgentInfoResult, Client } from 'eve/client';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import pMemoize from 'p-memoize';
import type pg from 'pg';

import {
  type ConversationId,
  sessionErrorResponse,
} from '@deepagents/sessions';

import type { SessionMirror } from '../mirror/index.ts';
import {
  type RegenerateMarks,
  RegenerateRefusedError,
} from '../regenerate/index.ts';
import type { Uploads } from '../uploads/index.ts';
import {
  type ChannelEnv,
  type ChannelHost,
  NO_STORE,
  address,
  ended,
  methodNotAllowed,
  receivedConversation,
  refusedForGood,
} from './channel-host.ts';
import { DeliveryStartedNoTurnError } from './delivery-started-no-turn-error.ts';
import { MessageIdReusedError } from './message-id-reused-error.ts';
import { ReceiveRefusedError } from './receive-refused-error.ts';
import {
  EVENTS_ROUTE_PATH,
  HISTORY_ROUTE_PATH,
  SESSION_ARCHIVE_ROUTE_PATH,
  SESSION_ROUTE_PATH,
  SESSION_TITLE_ROUTE_PATH,
  SESSION_UNARCHIVE_ROUTE_PATH,
  sessionRoutes,
} from './session-routes.ts';
import { StaleTurnError } from './stale-turn-error.ts';
import { turnRoutes } from './turn-routes.ts';
import {
  SESSION_UPLOADS_ROUTE_PATH,
  SESSION_UPLOAD_ROUTE_PATH,
  uploadRoutes,
} from './upload-routes.ts';

export interface DeepagentsChannelOptions {
  /**
   * A host pool on the mirror's database: the channel serializes each
   * session's sends and regenerates there. The host does nothing before the
   * first lock: the lock store makes its sequence in `schema` then, so the
   * pool's role needs `CREATE` on the schema. Never ended here.
   */
  readonly pool: pg.Pool;
  /** Default: `public`. */
  readonly schema?: string;
  /** Opens the mirror the channel reads and writes; called once, on the first request, so `eve build` loads the channel without a database, and again after it rejects. */
  readonly mirror: () => Promise<SessionMirror>;
  /**
   * An eve client with the mirror principal's operator credentials, which
   * eve's channel grants `allowAgentInfo`: `/info` reads each agent's model
   * and subagents from `GET /eve/v1/info`, which `describe()` lacks.
   */
  readonly client: Client;
  readonly marks: RegenerateMarks;
  readonly auth: AuthFn | readonly AuthFn[];
  /**
   * The composer's uploads, from `@deepagents/eve/uploads`: the upload
   * routes, their `/info` capability and the reminder that lists a
   * message's attached files for the model. Without it the routes answer 404.
   */
  readonly uploads?: Uploads;
}

const HEALTH_ROUTE_PATH = '/health';
const INFO_ROUTE_PATH = '/info';

/** Every path the channel answers; each method of each one reaches the same router. */
const PATHS = [
  HEALTH_ROUTE_PATH,
  INFO_ROUTE_PATH,
  HISTORY_ROUTE_PATH,
  EVENTS_ROUTE_PATH,
  SESSION_ROUTE_PATH,
  SESSION_ARCHIVE_ROUTE_PATH,
  SESSION_UNARCHIVE_ROUTE_PATH,
  SESSION_TITLE_ROUTE_PATH,
  '/session/:sessionId/stream',
  '/session/:sessionId/cancel',
  '/session/:sessionId/turn/:turnId',
  '/session/:sessionId/turn/:turnId/cancel',
  SESSION_UPLOADS_ROUTE_PATH,
  SESSION_UPLOAD_ROUTE_PATH,
] as const;

/** The features `/info` advertises, each at its path under the channel's root, as today's `http()` lists them. */
const CAPABILITIES = {
  history: { href: HISTORY_ROUTE_PATH },
  chat: { href: '/session' },
  events: { href: EVENTS_ROUTE_PATH },
  archive: { href: '/session' },
  unarchive: { href: '/session' },
  delete: { href: '/session' },
  title: { href: '/session' },
} as const;

/**
 * The eve channel that serves today's `@deepagents/agent/http` contract over
 * eve (ADR 0008): `POST /session/:sessionId`, its stream, read, turn status
 * and cancel routes, the session routes (history, archive, unarchive, title,
 * delete and the `/events` owner feed), the upload routes when `uploads` is
 * given, `/info` and `/health`. The
 * session's address is the conversation, and every call that reaches eve
 * comes after the mirror's owner check. Its `receive` starts a new chat for
 * the sender of `to(channel, {}).send(...)`, such as a schedule's creator.
 */
export function deepagentsChannel(
  options: DeepagentsChannelOptions,
): Channel<undefined, Record<string, never>> {
  const app = new Hono<ChannelEnv>();
  app.onError((error, context) => {
    if (error instanceof HTTPException) {
      return context.json(
        { cause: error.cause, error: error.message },
        error.status,
        NO_STORE,
      );
    }
    const sessionError = sessionErrorResponse(
      error,
      context.req.param('sessionId'),
    );
    if (sessionError) {
      return context.json(sessionError.body, sessionError.status, NO_STORE);
    }
    if (error instanceof RegenerateRefusedError) {
      return context.json(
        {
          cause: {
            code: 'zukhruf/session-regenerate-refused',
            detail: error.message,
          },
          error: 'Nothing to regenerate',
        },
        409,
        NO_STORE,
      );
    }
    if (error instanceof MessageIdReusedError) {
      return context.json(
        {
          cause: {
            code: 'zukhruf/session-message-id-reused',
            detail: error.message,
          },
          error: 'Message id is reused',
        },
        409,
        NO_STORE,
      );
    }
    if (error instanceof StaleTurnError) {
      return context.json(
        {
          cause: {
            code: 'zukhruf/session-turn-stale',
            detail: `The approvals of turn ${error.turnId} are no longer open in session ${context.req.param('sessionId') ?? ''}`,
          },
          error: 'Session turn is stale',
        },
        409,
        NO_STORE,
      );
    }
    if (error instanceof DeliveryStartedNoTurnError) {
      return context.json(
        {
          cause: {
            code: 'zukhruf/session-delivery-started-no-turn',
            detail: error.message,
          },
          error: 'The message started no turn',
        },
        409,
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

  app.use('*', async (context, next) => {
    const authenticated = await routeAuth(context.req.raw, options.auth);
    if (authenticated instanceof Response) {
      if (authenticated.status !== 401) return authenticated;
      const challenge = authenticated.headers.get('www-authenticate');
      if (challenge !== null) context.header('www-authenticate', challenge);
      throw new HTTPException(401, {
        message: 'Authentication required',
        cause: {
          code: 'api/unauthenticated',
          detail: 'Authentication required to access Zukhruf',
        },
      });
    }
    context.set('auth', authenticated);
    return next();
  });

  app.get(INFO_ROUTE_PATH, async (context) => {
    const [agent, info] = await Promise.all([
      context.env.args.describe(),
      options.client.info(),
    ]);
    const model = runtimeModel(info.agent.model);
    return context.json(
      {
        root: agent.name,
        agents: [
          {
            name: agent.name,
            ...(agent.description === undefined
              ? {}
              : { description: agent.description }),
            ...(model === undefined ? {} : { model }),
            tools: agent.tools.map((tool) => tool.name),
            subagents: info.subagents.local.map((subagent) => subagent.name),
          },
        ],
        capabilities:
          options.uploads === undefined
            ? CAPABILITIES
            : {
                ...CAPABILITIES,
                uploads: {
                  href: '/session',
                  mediaTypes: options.uploads.mediaTypes,
                  maxBytes: options.uploads.maxBytes,
                },
              },
      },
      200,
      NO_STORE,
    );
  });
  app.all(INFO_ROUTE_PATH, (context) => methodNotAllowed(context, 'GET'));

  const routesHost = host(options);
  app.route('/', turnRoutes(routesHost));
  app.route('/', sessionRoutes(routesHost));
  if (options.uploads !== undefined) {
    app.route('/', uploadRoutes(routesHost, options.uploads));
  }
  app.all(SESSION_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'GET, POST, DELETE'),
  );

  const handler = (request: Request, args: RouteHandlerArgs) =>
    Promise.resolve(app.fetch(request, { args }));
  return defineChannel<undefined, undefined, Record<string, never>>({
    routes: PATHS.flatMap((path) =>
      [GET, HEAD, POST, PUT, PATCH, DELETE].map((method) =>
        method(path, handler),
      ),
    ),
    /*
     * A schedule's run or another channel starts a new chat for its sender,
     * who owns it (eve gives a schedule's sends its revalidated creator). The
     * send comes before the registration (ADR 0010): eve's schedule path gives
     * `create()` a random continuation token, so a redelivery that created
     * first would start a second session, while a send with the occurrence's
     * idempotency key reaches the first one. What no retry can start is a
     * `ReceiveRefusedError`: a deleted chat before the send, since eve would
     * run the key again in a new session, and a registration the mirror
     * refuses once the session it left is ended. The receive context reaches
     * no session by its id, and eve's schedule path only sends, so the
     * operator's client ends it.
     */
    async receive(input, { from }) {
      if (input.auth === null || input.auth.principalType === 'runtime') {
        throw new ReceiveRefusedError(
          'deepagentsChannel starts a chat only for a person, its owner',
        );
      }
      const conversation = receivedConversation(
        input.auth.principalId,
        input.idempotencyKey,
      );
      const mirror = await routesHost.mirror();
      try {
        await mirror.refuseDeleted(conversation);
      } catch (error) {
        throw refusedForGood(error) ? chatRefused(conversation, error) : error;
      }
      // eve reads its send options from the input and passes over the message and the empty target.
      const delivery = await from(address(conversation)).send(
        input.message,
        input,
      );
      // The receive context has no `describe()`; eve's agent info names the agent as it does.
      const info = await options.client.info();
      try {
        await mirror.register({
          sessionId: delivery.sessionId,
          conversation,
          agentName: info.agent.name,
        });
      } catch (error) {
        if (!refusedForGood(error)) throw error;
        await ended(() =>
          options.client.sessions.attach(delivery.sessionId).end(),
        );
        throw chatRefused(conversation, error);
      }
      return delivery;
    },
  });
}

/** The refusal of a received chat that the mirror refused for good with `cause`. */
function chatRefused(
  { chatId }: ConversationId,
  cause: unknown,
): ReceiveRefusedError {
  return new ReceiveRefusedError(
    `The mirror refuses chat ${chatId}: ${Error.isError(cause) ? cause.message : String(cause)}`,
    { cause },
  );
}

/**
 * The agent's model as today's `/info` names it, `{ provider, modelId }`, the
 * AI SDK model's own fields: eve names an external model
 * `<provider>/<modelId>`, and a gateway model by the gateway's id. A model
 * resolved per call (`routing.kind: 'dynamic'`) has no static one.
 */
function runtimeModel(
  model: AgentInfoResult['agent']['model'],
): { readonly provider: string; readonly modelId: string } | undefined {
  if (model.id === undefined) return undefined;
  if (model.routing.kind === 'gateway') {
    return { provider: 'gateway', modelId: model.id };
  }
  const { provider } = model.routing;
  return {
    provider,
    modelId: model.id.startsWith(`${provider}/`)
      ? model.id.slice(provider.length + 1)
      : model.id,
  };
}

function host(options: DeepagentsChannelOptions): ChannelHost {
  // Once, on the first request; a rejection is not kept, so the next request opens again.
  const opened = pMemoize(async () => {
    const mirror = await options.mirror();
    const store = new PostgresStore(
      new PostgresDatabase(new NodePostgresQueryable(options.pool), {
        schema: options.schema ?? 'public',
      }),
      { heartbeatInterval: 5_000, clock: globalThis },
    );
    return { mirror, mutex: new Mutex(store) };
  });
  return {
    async mirror() {
      return (await opened()).mirror;
    },
    marks: options.marks,
    ...(options.uploads === undefined ? {} : { uploads: options.uploads }),
    async serialized(sessionId, task) {
      return (await opened()).mutex.acquire(`eve-channel:${sessionId}`, task);
    },
  };
}
