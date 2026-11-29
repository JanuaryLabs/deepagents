import {
  type FlexibleSchema,
  createJsonResponseHandler,
  delay,
  isAbortError,
  parseJsonEventStream,
  safeParseJSON,
} from '@ai-sdk/provider-utils';
import {
  APICallError,
  DefaultChatTransport,
  type UIMessage,
  validateUIMessages,
} from 'ai';

import { type ElementDescriptor, toDescriptor } from '@deepagents/elements';

import type { GenAIInteractiveElement } from '../elements/interactive-element.ts';
import type { SerializedToolRegistry } from './tools-schema.ts';
import { TurnRefusedError } from './turn-refused-error.ts';
import {
  type ZukhrufCapabilities,
  type ZukhrufEvent,
  type ZukhrufHistoryItem,
  type ZukhrufSession,
  eventSchema,
  historySchema,
  infoSchema,
  sessionBodySchema,
  sessionNotFoundSchema,
  uploadReceiptSchema,
} from './zukhruf-protocol.ts';

/** Carries the URI-encoded original filename alongside the raw upload body. */
const UPLOAD_FILENAME_HEADER = 'x-upload-filename';

/** The wait before `events()` reopens a dropped or ended `GET /events`. */
const RECONNECT_MS = 3000;

export interface ZukhrufChatTransportOptions {
  /** `GET /info`'s capabilities; `ZukhrufChatTransport.discover` reads them. */
  capabilities: ZukhrufCapabilities;
  fetch?: typeof globalThis.fetch;
  tools?: SerializedToolRegistry;
  /**
   * Interactive elements the client can render. Only their serializable
   * descriptors go over the wire; `component`/`tips` never leave the client.
   */
  elements?: GenAIInteractiveElement[];
}

type AcceptedTurn = {
  ok: true;
  sessionId: string;
  turnId: string;
};

export class ZukhrufChatTransport extends DefaultChatTransport<UIMessage> {
  /**
   * Read the server's `GET /info` once and build the transport from its
   * capabilities. A refused read throws the AI SDK's `APICallError`.
   */
  static async discover(
    info: string,
    {
      signal,
      ...options
    }: Omit<ZukhrufChatTransportOptions, 'capabilities'> & {
      signal?: AbortSignal;
    } = {},
  ): Promise<ZukhrufChatTransport> {
    const { capabilities } = await read(
      options.fetch ?? defaultFetch,
      info,
      infoSchema,
      signal,
    );
    return new ZukhrufChatTransport({ ...options, capabilities });
  }

  readonly capabilities: ZukhrufCapabilities;
  private readonly sessionsApi: string;
  private readonly request: typeof globalThis.fetch;

  constructor({
    capabilities,
    fetch: request = defaultFetch,
    tools = {},
    elements = [],
  }: ZukhrufChatTransportOptions) {
    const sessionsApi = trimTrailingSlash(capabilities.chat.href);
    const descriptors: ElementDescriptor[] = elements.map(toDescriptor);
    super({
      api: sessionsApi,
      fetch: async (input, init) => {
        const response = await request(input, init);
        if ((init?.method ?? 'GET').toUpperCase() !== 'POST') {
          return response;
        }
        // http() answers a turn it will not run with a 4xx before any write; a 5xx or a lost POST may have stored it.
        if (response.status >= 400 && response.status < 500) {
          throw new TurnRefusedError(
            await refusal(response, String(input), 'The turn was refused.'),
            { withdrawn: false, uploaded: [] },
          );
        }
        if (!response.ok) {
          return response;
        }

        const accepted = await response.json();
        if (!isAcceptedTurn(accepted)) {
          throw new Error('Zukhruf returned an invalid accepted-turn response');
        }
        const sessionApi = trimTrailingSlash(String(input));
        const sessionId = decodeURIComponent(
          sessionApi.slice(sessionApi.lastIndexOf('/') + 1),
        );
        if (accepted.sessionId !== sessionId) {
          throw new Error('Zukhruf returned a different session ID');
        }

        return request(`${sessionApi}/stream`, {
          headers: { accept: 'text/event-stream' },
          method: 'GET',
          signal: init?.signal,
        });
      },
      prepareSendMessagesRequest: ({ id, messages, trigger }) => {
        const message = messages[messages.length - 1];
        if (!message) throw new Error('A message is required');
        return {
          api: sessionApi(sessionsApi, id),
          body: {
            sessionId: id,
            message,
            trigger,
            ...(Object.keys(tools).length > 0 ? { tools } : {}),
            ...(descriptors.length > 0 ? { elements: descriptors } : {}),
          },
        };
      },
      prepareReconnectToStreamRequest: ({ headers, id }) => ({
        api: `${sessionApi(sessionsApi, id)}/stream`,
        headers,
      }),
    });
    this.capabilities = capabilities;
    this.sessionsApi = sessionsApi;
    this.request = request;
  }

  /**
   * The user's conversations in the server's order; `archived` lists only the
   * archived ones. A refused read throws the AI SDK's `APICallError`.
   */
  history(
    options: { archived?: boolean; signal?: AbortSignal } = {},
  ): Promise<ZukhrufHistoryItem[]> {
    const href = this.capabilities.history.href;
    return read(
      this.request,
      options.archived ? `${href}?archived=true` : href,
      historySchema,
      options.signal,
    );
  }

  /**
   * Read a conversation to start a chat from. Resolves `undefined` when the
   * server has no such session for this user, such as a new chat's id; any
   * other refusal throws the AI SDK's `APICallError`.
   */
  async open(
    chatId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ZukhrufSession | undefined> {
    const url = sessionApi(this.sessionsApi, chatId);
    const response = await this.request(url, { signal: options.signal });
    if (!response.ok) {
      const error = await refusal(response, url, 'Failed to open the session.');
      if (
        response.status === 404 &&
        (
          await safeParseJSON({
            text: error.responseBody ?? '',
            schema: sessionNotFoundSchema,
          })
        ).success
      ) {
        return undefined;
      }
      throw error;
    }
    const { value } = await createJsonResponseHandler(sessionBodySchema)({
      url,
      requestBodyValues: undefined,
      response,
    });
    return {
      // The AI SDK rejects an empty list, and a session's read is empty until its first visible message.
      messages:
        value.messages.length === 0
          ? []
          : await validateUIMessages<UIMessage>({ messages: value.messages }),
      resume: value.status.type === 'active',
      turns: value.turns,
      ...(value.archivedAt === undefined
        ? {}
        : { archivedAt: value.archivedAt }),
    };
  }

  /**
   * The user's live changes from `GET /events`, read through the transport's
   * `fetch`. Every `ready` means "read `history()` again": the stream opened,
   * reopened, or a server source reset, and the server keeps no log to replay.
   * A stream that drops or ends reopens after 3 s; a refused connect throws
   * the AI SDK's `APICallError` and ends the iteration. An event this client
   * does not know is skipped. Aborting `signal` ends the iteration.
   */
  async *events({
    signal,
  }: {
    signal: AbortSignal;
  }): AsyncGenerator<ZukhrufEvent, void> {
    const url = this.capabilities.events.href;
    while (!signal.aborted) {
      try {
        const response = await this.request(url, {
          signal,
          headers: { accept: 'text/event-stream' },
        });
        if (!response.ok || !response.body) {
          throw await refusal(response, url, 'Failed to read the events.');
        }
        for await (const event of parseJsonEventStream({
          stream: response.body,
          schema: eventSchema,
        })) {
          if (event.success) yield event.value;
        }
      } catch (error) {
        if (signal.aborted) return;
        // Fetch reports a network error, before or during the body, as a TypeError.
        if (!(error instanceof TypeError)) throw error;
      }
      await delay(RECONNECT_MS, { abortSignal: signal }).catch(
        (error: unknown) => {
          if (!isAbortError(error)) throw error;
        },
      );
    }
  }

  /**
   * Store an image under the session and return its receipt. The session does
   * not need to exist yet. A refused upload throws the AI SDK's `APICallError`
   * with the response's status and text, as a refused send does. An aborted
   * `signal` aborts the request, and the upload rejects with its `AbortError`.
   * The signal is optional, as `fetch`'s is: a host that uploads a prefill's
   * files has no Stop to abort them with.
   */
  async uploadFile(
    sessionId: string,
    file: File,
    options?: { signal?: AbortSignal },
  ) {
    const url = `${sessionApi(this.sessionsApi, sessionId)}/uploads`;
    const response = await this.request(url, {
      method: 'POST',
      signal: options?.signal,
      headers: {
        'content-type': file.type,
        [UPLOAD_FILENAME_HEADER]: encodeURIComponent(file.name),
      },
      body: file,
    });
    if (!response.ok) {
      throw await refusal(response, url, 'Failed to upload the file.');
    }
    const { value } = await createJsonResponseHandler(uploadReceiptSchema)({
      url,
      requestBodyValues: undefined,
      response,
    });
    return value;
  }

  /**
   * Cancel the session's running turn, and resolve once Zukhruf answers. A
   * stopped stream does not cancel the turn: leaving a chat lets its answer
   * finish on the server. A refused cancel throws the AI SDK's `APICallError`
   * with the response's status and text, as a refused upload does.
   */
  async cancel(sessionId: string): Promise<void> {
    const url = `${sessionApi(this.sessionsApi, sessionId)}/cancel`;
    const response = await this.request(url, { method: 'POST' });
    if (!response.ok) {
      throw await refusal(response, url, 'Failed to cancel the turn.');
    }
  }
}

function defaultFetch(input: RequestInfo | URL, init?: RequestInit) {
  return globalThis.fetch(input, init);
}

async function read<T>(
  request: typeof globalThis.fetch,
  url: string,
  schema: FlexibleSchema<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  const response = await request(url, { signal });
  if (!response.ok) {
    throw await refusal(response, url, `Failed to read ${url}.`);
  }
  const { value } = await createJsonResponseHandler(schema)({
    url,
    requestBodyValues: undefined,
    response,
  });
  return value;
}

/** A refused Zukhruf request as the AI SDK's `APICallError`, as `createUIApiCallError` reads a refused send. */
async function refusal(response: Response, url: string, summary: string) {
  const responseBody = await response.text();
  return new APICallError({
    message: responseBody || summary,
    url,
    requestBodyValues: undefined,
    statusCode: response.status,
    responseBody,
  });
}

function sessionApi(sessionsApi: string, sessionId: string) {
  return `${sessionsApi}/${encodeURIComponent(sessionId)}`;
}

function trimTrailingSlash(value: string) {
  return value.replace(/\/$/, '');
}

function isAcceptedTurn(value: unknown): value is AcceptedTurn {
  return (
    typeof value === 'object' &&
    value !== null &&
    'ok' in value &&
    value.ok === true &&
    'sessionId' in value &&
    typeof value.sessionId === 'string' &&
    'turnId' in value &&
    typeof value.turnId === 'string'
  );
}
