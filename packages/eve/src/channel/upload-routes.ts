import { validate } from '@sdk-it/hono/runtime';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { MIMEType } from 'node:util';
import z from 'zod';

import {
  ConversationArchivedError,
  sessionIdSchema,
} from '@deepagents/sessions';

import {
  type UploadPlace,
  type UploadReceipt,
  type Uploads,
  isUploadMediaType,
} from '../uploads/index.ts';
import {
  type ChannelEnv,
  type ChannelHost,
  NO_STORE,
  callerConversation,
  methodNotAllowed,
  ownSession,
  ownedBy,
  registered,
  started,
} from './channel-host.ts';

export const UPLOAD_FILENAME_HEADER = 'x-upload-filename';
export const SESSION_UPLOADS_ROUTE_PATH = '/session/:sessionId/uploads';
export const SESSION_UPLOAD_ROUTE_PATH = `${SESSION_UPLOADS_ROUTE_PATH}/:fileId`;

const IMMUTABLE = {
  'cache-control': 'private, max-age=31536000, immutable',
} as const;
const uploadFilenameSchema = z
  .string()
  .min(1)
  .transform((encoded, context) => {
    try {
      return decodeURIComponent(encoded);
    } catch {
      context.addIssue({
        code: 'custom',
        message: `${UPLOAD_FILENAME_HEADER} must be URI-encoded`,
      });
      return z.NEVER;
    }
  });

/**
 * Today's upload routes (`@deepagents/agent/uploads/http`) over eve:
 * `POST /session/:sessionId/uploads` stores one file in the conversation's
 * directory of its eve session's sandbox and answers its receipt, and
 * `GET`/`HEAD …/uploads/:fileId` serve it to its owner, with single byte
 * ranges. An upload is a conversation's first act as often as its first
 * message: the composer uploads before it sends, so an upload starts the
 * conversation's session as a message does, and its sandbox is that
 * session's. The route shapes and the byte-range reading are a copy of the
 * old engine's `uploadsHttp` (packages/agent/src/plugins/uploads/http.ts),
 * which this package may not import (ADR 0001). Both engines stay, so this
 * strike-2 copy ends only by extraction at a third consumer (#8937); mirror a
 * fix in both until then.
 */
export function uploadRoutes(host: ChannelHost, uploads: Uploads) {
  const app = new Hono<ChannelEnv>();
  app.post(
    SESSION_UPLOADS_ROUTE_PATH,
    bodyLimit({
      maxSize: uploads.maxBytes,
      onError: () => {
        throw new HTTPException(413, {
          message: 'Upload is too large',
          cause: {
            code: 'api/payload-too-large',
            detail: `Upload exceeds ${uploads.maxBytes} bytes`,
          },
        });
      },
    }),
    validate((payload) => ({
      sessionId: { select: payload.params.sessionId, against: sessionIdSchema },
      name: {
        select: payload.headers[UPLOAD_FILENAME_HEADER],
        against: uploadFilenameSchema,
      },
    })),
    async (context) => {
      const { sessionId, name } = context.var.input;
      const mediaType = essence(context.req.header('content-type'));
      if (
        mediaType === undefined ||
        !isUploadMediaType(mediaType) ||
        !uploads.mediaTypes.includes(mediaType)
      ) {
        throw new HTTPException(415, {
          message: 'Unsupported Media Type',
          cause: {
            code: 'zukhruf/unsupported-media-type',
            detail: `Uploads must be one of ${uploads.mediaTypes.join(', ')}`,
          },
        });
      }
      const data = new Uint8Array(await context.req.arrayBuffer());
      const auth = context.var.auth;
      const conversation = callerConversation(auth, sessionId);
      const mirror = await host.mirror();
      const known = await registered(mirror, conversation);
      const mirrored =
        known === undefined
          ? await started(context.env.args, mirror, conversation, auth)
          : await ownedBy(context.env.args, conversation, known);
      if (mirrored.archivedAt !== undefined) {
        throw new ConversationArchivedError(sessionId);
      }
      const { fileId, path } = await uploads.write(
        { conversation, sessionId: mirrored.sessionId },
        { data, mediaType },
      );
      return context.json(
        {
          path,
          name,
          mediaType,
          size: data.byteLength,
          url: new URL(
            `/session/${sessionId}/uploads/${fileId}`,
            context.req.url,
          ).href,
        } satisfies UploadReceipt,
        201,
        NO_STORE,
      );
    },
  );
  app.all(SESSION_UPLOADS_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'POST'),
  );

  app.on(
    ['GET', 'HEAD'],
    SESSION_UPLOAD_ROUTE_PATH,
    validate((payload) => ({
      sessionId: { select: payload.params.sessionId, against: sessionIdSchema },
    })),
    async (context) => {
      const { sessionId } = context.var.input;
      const fileId = context.req.param('fileId');
      const conversation = callerConversation(context.var.auth, sessionId);
      const mirrored = await ownSession(
        await host.mirror(),
        context.env.args,
        conversation,
      );
      const place: UploadPlace = {
        conversation,
        sessionId: mirrored.sessionId,
      };
      const upload = await uploads.read(place, fileId);
      if (upload === undefined) {
        throw new HTTPException(404, {
          message: 'Upload not found',
          cause: {
            code: 'zukhruf/upload-not-found',
            detail: `Upload ${fileId} does not exist in session ${sessionId}`,
          },
        });
      }
      // Byte ranges let <video>/<audio> seek and let Safari play at all; the
      // whole file is already in memory, so a range is a plain subarray.
      const total = upload.data.byteLength;
      const headers = {
        'content-type': upload.mediaType,
        'accept-ranges': 'bytes',
        ...IMMUTABLE,
      };
      const rangeHeader = context.req.header('range');
      const head = context.req.method === 'HEAD';
      if (rangeHeader === undefined) {
        const full = { ...headers, 'content-length': String(total) };
        return head
          ? context.body(null, 200, full)
          : context.body(upload.data, 200, full);
      }
      const range = parseByteRange(rangeHeader, total);
      if (range === undefined) {
        return context.body(null, 416, {
          ...headers,
          'content-range': `bytes */${total}`,
        });
      }
      const partial = {
        ...headers,
        'content-range': `bytes ${range.start}-${range.end}/${total}`,
        'content-length': String(range.end - range.start + 1),
      };
      return head
        ? context.body(null, 206, partial)
        : context.body(
            upload.data.subarray(range.start, range.end + 1),
            206,
            partial,
          );
    },
  );
  app.all(SESSION_UPLOAD_ROUTE_PATH, (context) =>
    methodNotAllowed(context, 'GET, HEAD'),
  );

  return app;
}

/**
 * The media type a Content-Type names, lowercased and without parameters;
 * `undefined` when there is none. `validate` already refused one that does
 * not parse by its rules; one WHATWG's stricter grammar refuses is a 415 too.
 */
function essence(contentType: string | undefined): string | undefined {
  if (contentType === undefined) return undefined;
  try {
    return new MIMEType(contentType).essence;
  } catch (error) {
    if (!(
      Error.isError(error) &&
      'code' in error &&
      error.code === 'ERR_INVALID_MIME_SYNTAX'
    )) {
      throw error;
    }
    throw new HTTPException(415, {
      message: 'Unsupported Media Type',
      cause: {
        code: 'api/unsupported-media-type',
        detail: 'Invalid content type header',
      },
    });
  }
}

/**
 * One `bytes=` range (RFC 9110 §14.1.2): `a-b`, `a-`, or `-n`; `undefined`
 * when the header is malformed, multi-range, or unsatisfiable.
 */
function parseByteRange(
  header: string,
  total: number,
): { start: number; end: number } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null || total === 0) return undefined;
  const [, first, last] = match;
  if (first === '' && last === '') return undefined;
  if (first === '') {
    const suffix = Number(last);
    if (suffix === 0) return undefined;
    return { start: Math.max(total - suffix, 0), end: total - 1 };
  }
  const start = Number(first);
  const end = last === '' ? total - 1 : Math.min(Number(last), total - 1);
  if (start > end || start >= total) return undefined;
  return { start, end };
}
