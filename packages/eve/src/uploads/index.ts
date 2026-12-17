import type { UIMessage } from 'ai';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';

import { synthesizeReminderMessage } from '@deepagents/context';
import {
  type SandboxContext,
  type SandboxFilesEnvironment,
  SandboxNotFoundError,
} from '@deepagents/sandbox';
import { type ConversationId, attachedUploads } from '@deepagents/sessions';

const extensionByMediaType = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/wav': 'wav',
} as const;

export type UploadMediaType = keyof typeof extensionByMediaType;

export const UPLOAD_MEDIA_TYPES: readonly UploadMediaType[] =
  Object.keys(extensionByMediaType).filter(isUploadMediaType);

/** Every extension the store writes, plus the `jpeg` spelling it accepts on read. */
const mediaTypeByExtension: Readonly<Record<string, UploadMediaType>> = {
  ...Object.fromEntries(
    Object.entries(extensionByMediaType).map(([mediaType, extension]) => [
      extension,
      mediaType,
    ]),
  ),
  jpeg: 'image/jpeg',
};

/** `<uuid>.<ext>` is the only file name this store writes or reads. */
const UPLOAD_FILE_ID_PATTERN = new RegExp(
  `^[0-9a-f-]{36}\\.(${Object.keys(mediaTypeByExtension).join('|')})$`,
);

export function isUploadMediaType(
  mediaType: string,
): mediaType is UploadMediaType {
  return Object.hasOwn(extensionByMediaType, mediaType);
}

export interface UploadsOptions {
  /**
   * The environment `DeepagentsSandbox` runs the agent's sessions in: a
   * conversation's files go to the sandbox of the eve session behind it,
   * which the session's id names (ADR 0005). The store reaches them through
   * its `files`, so an upload or a read never starts the sandbox: the next
   * turn that opens it finds them. Only an upload makes the sandbox, with
   * `create`, when the session has none; a read never does.
   */
  readonly environment: SandboxFilesEnvironment;
  /** Absolute sandbox directory that receives `<userId>/<chatId>/<fileId>` files. */
  readonly directory: string;
  /** The most bytes one upload may hold; `/info` advertises it, so a client refuses a larger file before it uploads. */
  readonly maxBytes: number;
  /**
   * Media types the composer may upload: the kinds the agent's model reads.
   * Default: every type in {@link UPLOAD_MEDIA_TYPES}.
   */
  readonly mediaTypes?: readonly [UploadMediaType, ...UploadMediaType[]];
}

/** Where a conversation's uploads live: its chat's directory, in the sandbox of the eve session behind it. */
export interface UploadPlace {
  readonly conversation: ConversationId;
  /** The eve session behind the conversation, whose id names its sandbox. */
  readonly sessionId: string;
}

export interface StoredUpload {
  readonly data: Uint8Array<ArrayBuffer>;
  readonly mediaType: UploadMediaType;
}

export interface WrittenUpload {
  readonly fileId: string;
  /** Absolute sandbox path of the stored file. */
  readonly path: string;
}

/**
 * What `POST /session/:sessionId/uploads` answers. The composer keeps it and
 * sends it back under `message.metadata.uploads` on the turn that attaches it.
 */
export interface UploadReceipt {
  /** Absolute sandbox path the model reads with the sandbox read tool. */
  readonly path: string;
  /** Client file name from the `x-upload-filename` header. */
  readonly name: string;
  readonly mediaType: UploadMediaType;
  /** Byte length of the stored file. */
  readonly size: number;
  /** `GET` route serving the bytes for rendering. */
  readonly url: string;
}

/** The composer's uploads, kept in the conversation's sandbox, for `deepagentsChannel`'s `uploads` option. */
export interface Uploads {
  /** Media types the composer may upload, in the order the host named them. */
  readonly mediaTypes: readonly UploadMediaType[];
  readonly maxBytes: number;
  /**
   * Stores one file in the conversation's directory of the session's
   * sandbox, which it creates unstarted when there is none; never starts it.
   * The caller checked that the conversation is its person's.
   */
  write(place: UploadPlace, upload: StoredUpload): Promise<WrittenUpload>;
  /**
   * `undefined` for a file id this store never writes, a missing file and a
   * session with no sandbox. Never creates or starts the sandbox.
   */
  read(place: UploadPlace, fileId: string): Promise<StoredUpload | undefined>;
  /**
   * The reminder that lists, for the model, the files a person's message
   * attaches under `message.metadata.uploads`, the conversation's own only;
   * `undefined` when it attaches none.
   */
  reminder(
    conversation: ConversationId,
    message: UIMessage,
  ): string | undefined;
}

/**
 * Keep composer uploads (images, video, audio) in the conversation's eve
 * session sandbox and tell the model where the files a message attaches
 * live, as the old engine's `uploads()` plugin does. The media-type table,
 * the file-id pattern, the scope checks and the reminder's preamble are a
 * copy of that plugin's (packages/agent/src/plugins/uploads/index.ts), which
 * this package may not import (ADR 0001); the preamble names eve's
 * `read_file` tool. Both engines stay, so this strike-2 copy ends only by
 * extraction at a third consumer (#8937); mirror a fix in both until then.
 */
export function uploads(options: UploadsOptions): Uploads {
  const { environment, directory, maxBytes } = options;
  const mediaTypes: readonly UploadMediaType[] =
    options.mediaTypes ?? UPLOAD_MEDIA_TYPES;
  if (typeof directory !== 'string' || !posix.isAbsolute(directory)) {
    throw new Error(
      `uploads: directory must be an absolute sandbox path, received ${JSON.stringify(directory)}`,
    );
  }
  if (mediaTypes.length === 0 || !mediaTypes.every(isUploadMediaType)) {
    throw new Error(
      `uploads: mediaTypes must name at least one of ${UPLOAD_MEDIA_TYPES.join(', ')}, received ${JSON.stringify(mediaTypes)}`,
    );
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new TypeError('uploads: maxBytes must be a positive safe integer');
  }
  const preamble = attachedUploadsPreamble(mediaTypes);
  return {
    mediaTypes,
    maxBytes,
    async write(place, { data, mediaType }) {
      const fileId = `${randomUUID()}.${extensionByMediaType[mediaType]}`;
      const path = posix.join(scopeFor(directory, place.conversation), fileId);
      const chat = sandboxChat(place);
      await environment.create(chat);
      await using files = await environment.files(chat);
      await files.writeBinaryFile({ path, content: data });
      return { fileId, path };
    },
    async read(place, fileId) {
      const extension = UPLOAD_FILE_ID_PATTERN.exec(fileId)?.[1];
      const mediaType =
        extension === undefined ? undefined : mediaTypeByExtension[extension];
      if (mediaType === undefined) return undefined;
      const path = posix.join(scopeFor(directory, place.conversation), fileId);
      let bytes: Uint8Array | null;
      try {
        await using files = await environment.files(sandboxChat(place));
        bytes = await files.readBinaryFile({ path });
      } catch (error) {
        if (error instanceof SandboxNotFoundError) return undefined;
        throw error;
      }
      if (bytes === null) return undefined;
      return { data: new Uint8Array(bytes), mediaType };
    },
    reminder(conversation, message) {
      const scope = scopeFor(directory, conversation);
      const attached = attachedUploads(message).filter(({ path }) =>
        isBelow(scope, path),
      );
      if (attached.length === 0) return undefined;
      return synthesizeReminderMessage(
        [
          preamble,
          ...attached.map(
            ({ path, name, mediaType, size }) =>
              `- ${path} (${name}, ${mediaType}, ${size} bytes)`,
          ),
        ].join('\n'),
        Date.now(),
      )
        .parts.flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n');
    },
  };
}

/**
 * The sandbox `DeepagentsSandbox` gives the place's session: its id names
 * it, and the conversation's person, the session's initiator, owns it.
 */
function sandboxChat(place: UploadPlace): SandboxContext {
  return { chatId: place.sessionId, userId: place.conversation.userId };
}

/** How to read the attachments and what their markers mean, for the kinds the host accepts only. */
function attachedUploadsPreamble(
  mediaTypes: readonly UploadMediaType[],
): string {
  const accepts = (kind: string) =>
    mediaTypes.some((mediaType) => mediaType.startsWith(`${kind}/`));
  const list = (type: 'conjunction' | 'disjunction', items: string[]) =>
    new Intl.ListFormat('en', { type }).format(items);
  const heic = mediaTypes.some(
    (mediaType) => mediaType === 'image/heic' || mediaType === 'image/heif',
  );
  const conversions = [
    ...(heic ? ['convert HEIC'] : []),
    ...(accepts('video') ? ['extract video frames'] : []),
  ];
  const markers = [
    ...(accepts('image') ? ['[Image #N]'] : []),
    ...(accepts('video') ? ['[Video #N]'] : []),
    ...(accepts('audio') ? ['[Audio #N]'] : []),
  ];

  let howToRead = '';
  if (accepts('image') || accepts('video')) {
    howToRead = 'read images by path with the read_file tool when needed';
    if (conversions.length > 0) {
      howToRead += ` (${list('conjunction', conversions)} with sandbox commands first)`;
    }
    howToRead += ', and ';
  }
  return `The user attached the files listed below for this turn; ${howToRead}${list('disjunction', markers)} in the message refers to the Nth listed file.`;
}

/** `<directory>/<userId>/<chatId>`; both identifiers must be one path segment. */
function scopeFor(directory: string, { userId, chatId }: ConversationId) {
  assertPathSegment('userId', userId);
  assertPathSegment('chatId', chatId);
  return posix.join(directory, userId, chatId);
}

function assertPathSegment(name: string, value: string): void {
  if (
    value.length === 0 ||
    value === '.' ||
    value === '..' ||
    value.includes('/')
  ) {
    throw new Error(
      `uploads: ${name} must be a single path segment, received "${value}"`,
    );
  }
}

/** `path` is already normalized (no `.`/`..` segments) and names something below `scope`. */
function isBelow(scope: string, path: string): boolean {
  return posix.normalize(path) === path && path.startsWith(`${scope}/`);
}
