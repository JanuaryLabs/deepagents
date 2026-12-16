import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

import {
  type ConversationArchivedError,
  type ConversationNotArchivedError,
  type ConversationNotFoundError,
  type EmptySessionTitleError,
  type TurnNotFoundError,
} from '@deepagents/sessions';
import type { AgentThreadLimitError } from '@deepagents/team';

import type { MessageIdReusedError } from '../../control-plane/message-id-reused-error.ts';
import type { StaleTurnError } from '../../control-plane/stale-turn-error.ts';
import { isNamedError } from '../../is-named-error.ts';
import type {
  AgentPluginDefinition,
  AgentPluginInitialization,
} from '../../runtime/agent-runtime.ts';
import {
  EVENTS_ROUTE_PATH,
  HISTORY_ROUTE_PATH,
  type OwnerEventSource,
  sessionRoutes,
} from './session-routes.ts';
import {
  type HttpEnv,
  type HttpRuntime,
  NO_STORE,
  SESSION_ROUTE_PATH,
  methodNotAllowed,
  mountPath,
} from './shared.ts';
import { turnRoutes } from './turn-routes.ts';

export type {
  ConversationOwnerEvent,
  OwnerEvent,
  OwnerEventSource,
} from './session-routes.ts';
export { type HttpEnv, type HttpRuntime, mountPath } from './shared.ts';
export {
  ZUKHRUF_SESSION_ID_HEADER,
  ZUKHRUF_TURN_ID_HEADER,
} from './turn-routes.ts';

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

const INFO_ROUTE_PATH = '/info';
const HEALTH_ROUTE_PATH = '/health';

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

  app.route('/', turnRoutes(runtime));
  app.route(
    '/',
    sessionRoutes(
      runtime,
      contributions.flatMap(({ events }) => (events ? [events] : [])),
    ),
  );
  app.all(SESSION_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'GET, POST, DELETE'),
  );

  for (const { authenticatedRoutes } of contributions) {
    if (authenticatedRoutes) app.route('/', authenticatedRoutes);
  }

  return app;
}
