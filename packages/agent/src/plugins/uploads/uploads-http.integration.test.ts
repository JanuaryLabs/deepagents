import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import type { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { Postgres } from '@zukhruf/testing/postgres';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { Hono } from 'hono';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { PgBoss } from 'pg-boss';
import { z } from 'zod';

import {
  AgentRuntime,
  type AgentStorage,
  EmbeddedAgentStorage,
  PostgresAgentStorage,
  defineAgent,
  defineSandbox,
  defineStack,
} from '@deepagents/agent';
import { type HttpEnv, http } from '@deepagents/agent/http';
import {
  type PublishedUpload,
  UPLOAD_MEDIA_TYPES,
  type UploadsOptions,
  uploads,
} from '@deepagents/agent/uploads';
import {
  UPLOAD_FILENAME_HEADER,
  type UploadReceipt,
  uploadsHttp,
} from '@deepagents/agent/uploads/http';
import { InMemoryContextStore, SqliteStreamStore } from '@deepagents/context';
import {
  type SandboxContext,
  type SandboxEnvironment,
} from '@deepagents/sandbox';
import { VirtualSandboxEnvironment } from '@deepagents/sandbox/virtual';
import { SqliteMailboxStore } from '@deepagents/team';

import { ControlledAgentStorage } from '../../testing/controlled-agent-storage.fixture.ts';
import { ControlledTurnQueue } from '../../testing/controlled-turn-queue.fixture.ts';
import { streamsFor } from '../../testing/streams-for.fixture.ts';
import { usage } from '../../testing/usage.fixture.ts';

/** A database in memory that stores `declaration`, applied as a host applies it before a store opens. */
function installed(declaration: SqliteDeclaration): DatabaseSync {
  const database = open(':memory:');
  declaration.apply(database, { rows: 'keep' });
  return database;
}

/** Installs the storage in its directory, as a host does before the first open, then opens it. */
async function openEmbeddedStorage(
  options: Parameters<typeof EmbeddedAgentStorage.open>[0],
) {
  await EmbeddedAgentStorage.install(options);
  return EmbeddedAgentStorage.open(options);
}

/** Installs the storage's tables on the pool, as a host does at deploy, then opens it. */
async function openPostgresStorage(
  options: Parameters<typeof PostgresAgentStorage.open>[0],
) {
  await PostgresAgentStorage.install(options);
  return PostgresAgentStorage.open(options);
}

/** Error bodies the HTTP plugin's error handler writes as `{ cause, error }`. */
const errorBodySchema = z.looseObject({
  cause: z.looseObject({ code: z.string() }),
});

/** `/info` discovery, keyed by capability name. */
const discoverySchema = z.looseObject({
  capabilities: z.record(z.string(), z.unknown()),
});

/** The receipt the upload route writes. */
const receiptSchema = z.strictObject({
  path: z.string(),
  name: z.string(),
  mediaType: z.enum(UPLOAD_MEDIA_TYPES),
  size: z.number(),
  url: z.string(),
}) satisfies z.ZodType<UploadReceipt>;

/** `publish_upload`'s JSON tool output. */
const publishedUploadSchema = z.strictObject({
  fileId: z.string(),
  path: z.string(),
  mediaType: z.enum(UPLOAD_MEDIA_TYPES),
  name: z.string(),
  href: z.string(),
  url: z.string().optional(),
}) satisfies z.ZodType<PublishedUpload>;

const MOUNT = '/zukhruf/v1';
const USER_HEADER = 'x-test-user';
const OWNER = 'owner-1';
const UPLOAD_DIRECTORY = '/workspace/uploads';
const PNG_PIXEL = Uint8Array.fromBase64(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
);
/** `ftyp` boxes are enough for the store, which never sniffs bytes. */
const MP4_HEADER = Uint8Array.fromHex(
  '0000002066747970697736d00000020069736f6d69736f32',
);
const HEIC_HEADER = Uint8Array.fromHex(
  '0000001866747970686569630000000068656963',
);
const MP3_HEADER = Uint8Array.fromHex('494433040000000000');
const MAX_UPLOAD_BYTES = 4096;
const PUBLIC_URL = `http://localhost${MOUNT}`;

const testPostgres = new Postgres({ environment: process.env });

const storages = [
  {
    name: 'embedded',
    open: async (resources: AsyncDisposableStack) => {
      const directory = resources.use(
        await new TemporaryFiles().directory('zukhruf-uploads-'),
      );
      return resources.use(
        await openEmbeddedStorage({ directory: directory.path }),
      );
    },
  },
  {
    name: 'postgres',
    open: async (resources: AsyncDisposableStack) => {
      const database = resources.use(await testPostgres.database());
      const boss = new PgBoss({ connectionString: database.connectionString });
      boss.on('error', () => {});
      await boss.start();
      resources.defer(() => boss.stop({ graceful: false }));
      return resources.use(
        await openPostgresStorage({
          pool: database.pool(),
          boss,
          queue: { pollingIntervalSeconds: 0.5 },
        }),
      );
    },
  },
] satisfies {
  name: string;
  open(resources: AsyncDisposableStack): Promise<AgentStorage>;
}[];

class ParkingTurnQueue extends ControlledTurnQueue {
  protected override async park(): Promise<void> {}
}

function textChunks(text: string): LanguageModelV4StreamPart[] {
  return [
    { type: 'text-start', id: 'text-1' },
    { type: 'text-delta', id: 'text-1', delta: text },
    { type: 'text-end', id: 'text-1' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage,
    },
  ];
}

function toolCallChunks(
  toolName: string,
  input: Record<string, unknown>,
): LanguageModelV4StreamPart[] {
  return [
    {
      type: 'tool-call',
      toolCallId: `call-${toolName}`,
      toolName,
      input: JSON.stringify(input),
    },
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
      usage,
    },
  ];
}

/** Streams the scripted chunk list for each successive model call, then keeps answering with text. */
function scriptedModel(script: LanguageModelV4StreamPart[][] = []) {
  const model: MockLanguageModelV4 = new MockLanguageModelV4({
    provider: 'test',
    modelId: 'uploads-model',
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks:
          script[model.doStreamCalls.length - 1] ??
          textChunks('I see a pixel.'),
      }),
    }),
  });
  return model;
}

/**
 * One real runtime over one virtual environment, whose chat keeps its files
 * across opens, the way a chat's container keeps its rootfs.
 */
async function harness(
  options: {
    withUploads?: boolean;
    mediaTypes?: UploadsOptions['mediaTypes'];
    script?: LanguageModelV4StreamPart[][];
    /** A real storage in place of the in-memory one whose turns the test runs by hand. */
    storage?: (resources: AsyncDisposableStack) => Promise<AgentStorage>;
  } = {},
) {
  const resources = new AsyncDisposableStack();
  const environment = new VirtualSandboxEnvironment();
  const streamStore = new SqliteStreamStore(
    resources.use(installed(SqliteStreamStore.declaration)),
  );
  const mailboxStore = new SqliteMailboxStore(
    resources.use(installed(SqliteMailboxStore.declaration)),
  );
  const uploaded = uploads({
    directory: UPLOAD_DIRECTORY,
    publicUrl: PUBLIC_URL,
    mediaTypes: options.mediaTypes,
  });
  const model = scriptedModel(options.script);
  const queue = new ParkingTurnQueue();
  const acquisitions: Array<{ chatId: string; userId: string }> = [];
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'uploads-agent',
      model,
      sandbox: defineSandbox({
        open: (chat) => {
          acquisitions.push(chat);
          return environment.open(chat);
        },
        resume: (chat) => environment.resume(chat),
        delete: (chat) => environment.delete(chat),
      }),
      instructions: [],
      plugins: [uploaded],
    }),
  );
  const storage =
    options.storage === undefined
      ? new ControlledAgentStorage({
          store: new InMemoryContextStore(),
          streams: streamsFor(streamStore),
          queue,
          mailboxStore,
        })
      : await options.storage(resources);
  const stack = defineStack(async () => ({ storage, clock: globalThis }));
  const runtime = await runtimeSetup.initialize(stack);
  resources.use(await runtime.work());

  const app = new Hono<HttpEnv>();
  app.use(`${MOUNT}/*`, (context, next) => {
    const userId = context.req.header(USER_HEADER);
    if (userId !== undefined && userId !== '') context.set('userId', userId);
    return next();
  });
  app.route(
    MOUNT,
    options.withUploads === false
      ? http(runtime)
      : http(runtime, uploadsHttp(uploaded, { maxBytes: MAX_UPLOAD_BYTES })),
  );

  return {
    app,
    environment,
    model,
    queue,
    acquisitions,
    runtime,
    uploads: runtime.plugin(uploaded),
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  };
}

/** Reads the stored bytes through a fresh open of the session's sandbox. */
async function storedBytes(
  environment: SandboxEnvironment,
  userId: string,
  sessionId: string,
  fileId: string,
): Promise<Uint8Array> {
  await using sandbox = await environment.open({ chatId: sessionId, userId });
  const bytes = await sandbox.readBinaryFile({
    path: `${UPLOAD_DIRECTORY}/${userId}/${sessionId}/${fileId}`,
  });
  assert.ok(bytes, `expected the stored file ${fileId}`);
  return new Uint8Array(bytes);
}

/** Writes a file into the session's sandbox the way an agent's bash tool would. */
async function writeSandboxFile(
  environment: SandboxEnvironment,
  chat: SandboxContext,
  path: string,
  content: Uint8Array,
): Promise<void> {
  await using sandbox = await environment.open(chat);
  await sandbox.writeBinaryFile({ path, content });
}

async function sessionDirectoryExists(
  environment: SandboxEnvironment,
  userId: string,
  sessionId: string,
): Promise<boolean> {
  await using sandbox = await environment.open({ chatId: sessionId, userId });
  return (
    (await sandbox.stat({
      path: `${UPLOAD_DIRECTORY}/${userId}/${sessionId}`,
    })) !== null
  );
}

function request(
  app: Hono<HttpEnv>,
  path: string,
  init: RequestInit & { user?: string } = {},
) {
  const { user = OWNER, ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set(USER_HEADER, user);
  return app.request(path, { ...rest, headers });
}

function upload(
  app: Hono<HttpEnv>,
  sessionId: string,
  init: {
    body?: RequestInit['body'];
    contentType?: string;
    filename?: string;
    user?: string;
  } = {},
) {
  const headers: Record<string, string> = {
    'content-type': init.contentType ?? 'image/png',
  };
  if (init.filename !== undefined) {
    headers[UPLOAD_FILENAME_HEADER] = encodeURIComponent(init.filename);
  }
  return request(app, `${MOUNT}/session/${sessionId}/uploads`, {
    method: 'POST',
    body: init.body ?? PNG_PIXEL,
    headers,
    user: init.user,
  });
}

function turn(
  app: Hono<HttpEnv>,
  sessionId: string,
  message: {
    parts: Array<Record<string, unknown>>;
    metadata?: Record<string, unknown>;
  },
) {
  return request(app, `${MOUNT}/session/${sessionId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      message: { id: `message-${randomUUID()}`, role: 'user', ...message },
      trigger: 'submit-message',
    }),
  });
}

/** Text of the latest user message the model received on its `call`th invocation. */
function promptedUserText(model: MockLanguageModelV4, call: number): string {
  const prompt = model.doStreamCalls[call]?.prompt;
  assert.ok(prompt, `the model was called ${call + 1} times`);
  const message = prompt.findLast((candidate) => candidate.role === 'user');
  assert.strictEqual(message?.role, 'user');
  return message.content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n');
}

test('uploads() requires an absolute sandbox directory and an absolute public URL', () => {
  assert.throws(
    () => uploads({ directory: 'relative' }),
    /directory must be an absolute sandbox path/,
  );
  assert.throws(
    () => uploads({ directory: '' }),
    /directory must be an absolute sandbox path/,
  );
  assert.throws(
    () => uploads({ directory: UPLOAD_DIRECTORY, publicUrl: 'zukhruf/v1' }),
    /publicUrl must be an absolute http\(s\) URL/,
  );
  assert.throws(
    () => uploads({ directory: UPLOAD_DIRECTORY, publicUrl: 'ftp://host/v1' }),
    /publicUrl must be an absolute http\(s\) URL/,
  );
  assert.throws(
    () =>
      uploadsHttp(uploads({ directory: UPLOAD_DIRECTORY }), { maxBytes: 0 }),
    /maxBytes must be a positive safe integer/,
  );
});

test('uploads reject path segments that can escape their owner and session scope', async () => {
  await using h = await harness();

  await assert.rejects(
    h.uploads.write(
      { userId: OWNER, sessionId: '../victim' },
      { data: PNG_PIXEL, mediaType: 'image/png' },
    ),
    /sessionId must be a single path segment/,
  );
  assert.equal(
    await sessionDirectoryExists(h.environment, OWNER, '../victim'),
    false,
  );
});

test('discovery advertises the uploads capability, with its media types and byte limit, only when it is composed', async () => {
  await using withCapability = await harness();
  await using withoutCapability = await harness({ withUploads: false });
  const sessionId = randomUUID();

  const present = discoverySchema.parse(
    await (await request(withCapability.app, `${MOUNT}/info`)).json(),
  );
  const absent = discoverySchema.parse(
    await (await request(withoutCapability.app, `${MOUNT}/info`)).json(),
  );

  assert.deepEqual(present.capabilities.uploads, {
    href: `${MOUNT}/session`,
    mediaTypes: [...UPLOAD_MEDIA_TYPES],
    maxBytes: MAX_UPLOAD_BYTES,
  });
  assert.equal(absent.capabilities.uploads, undefined);
  assert.equal(
    (await upload(withoutCapability.app, sessionId, { filename: 'pixel.png' }))
      .status,
    404,
  );
  assert.equal(
    (
      await withCapability.app.request(
        `${MOUNT}/session/${sessionId}/uploads`,
        {
          method: 'POST',
          body: PNG_PIXEL,
          headers: {
            'content-type': 'image/png',
            [UPLOAD_FILENAME_HEADER]: 'pixel.png',
          },
        },
      )
    ).status,
    401,
  );
});

test('POST /session/:sessionId/uploads stores the image in the session sandbox and returns a receipt naming its sandbox path', async () => {
  await using h = await harness();
  const sessionId = randomUUID();

  const response = await upload(h.app, sessionId, {
    filename: 'screen shot.png',
  });
  const receipt = receiptSchema.parse(await response.json());

  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const fileId = posix.basename(new URL(receipt.url).pathname);
  assert.deepEqual(receipt, {
    path: `${UPLOAD_DIRECTORY}/${OWNER}/${sessionId}/${fileId}`,
    name: 'screen shot.png',
    mediaType: 'image/png',
    size: PNG_PIXEL.byteLength,
    url: `http://localhost${MOUNT}/session/${sessionId}/uploads/${fileId}`,
  });
  assert.deepEqual(
    await storedBytes(h.environment, OWNER, sessionId, fileId),
    PNG_PIXEL,
  );

  const jpeg = receiptSchema.parse(
    await (
      await upload(h.app, sessionId, {
        filename: 'photo.jpg',
        contentType: 'image/jpeg; charset=binary',
      })
    ).json(),
  );
  assert.equal(jpeg.mediaType, 'image/jpeg');
  assert.match(jpeg.path, /\.jpg$/);

  const stored: Array<[string, Uint8Array, string, RegExp]> = [
    ['image/heic', HEIC_HEADER, 'IMG_0001.HEIC', /\.heic$/],
    ['video/mp4', MP4_HEADER, 'clip.mp4', /\.mp4$/],
    ['video/quicktime', MP4_HEADER, 'IMG_0002.MOV', /\.mov$/],
    ['audio/mpeg', MP3_HEADER, 'track.mp3', /\.mp3$/],
    ['audio/mp4', MP4_HEADER, 'voice.m4a', /\.m4a$/],
  ];
  for (const [contentType, body, filename, extension] of stored) {
    const receipt = receiptSchema.parse(
      await (
        await upload(h.app, sessionId, { body, contentType, filename })
      ).json(),
    );
    assert.deepEqual(
      { mediaType: receipt.mediaType, name: receipt.name, size: receipt.size },
      { mediaType: contentType, name: filename, size: body.byteLength },
    );
    assert.match(receipt.path, extension);
    assert.deepEqual(
      await storedBytes(
        h.environment,
        OWNER,
        sessionId,
        posix.basename(receipt.path),
      ),
      body,
    );
  }
});

test('POST /session/:sessionId/uploads requires a URI-encoded x-upload-filename header', async () => {
  await using h = await harness();
  const sessionId = randomUUID();

  const missing = await upload(h.app, sessionId);
  const malformed = await request(
    h.app,
    `${MOUNT}/session/${sessionId}/uploads`,
    {
      method: 'POST',
      body: PNG_PIXEL,
      headers: {
        'content-type': 'image/png',
        [UPLOAD_FILENAME_HEADER]: '%E0%A4%A',
      },
    },
  );

  for (const response of [missing, malformed]) {
    assert.equal(response.status, 400);
    assert.equal(
      errorBodySchema.parse(await response.json()).cause.code,
      'api/validation-failed',
    );
  }
  assert.equal(
    await sessionDirectoryExists(h.environment, OWNER, sessionId),
    false,
  );
});

test("POST /session/:sessionId/uploads answers 404 on another user's session without acquiring its sandbox", async () => {
  await using h = await harness();
  const sessionId = randomUUID();
  const started = await turn(h.app, sessionId, {
    parts: [{ type: 'text', text: 'Hello' }],
  });
  assert.equal(started.status, 202);
  await h.queue.runNext();

  const response = await upload(h.app, sessionId, {
    filename: 'pixel.png',
    user: 'owner-2',
  });
  const body = await response.text();

  assert.equal(response.status, 404);
  assert.equal(
    errorBodySchema.parse(JSON.parse(body)).cause.code,
    'zukhruf/session-not-found',
  );
  assert.doesNotMatch(body, new RegExp(OWNER));
  assert.deepEqual(
    h.acquisitions.filter((context) => context.userId === 'owner-2'),
    [],
  );
  assert.equal(
    await sessionDirectoryExists(h.environment, 'owner-2', sessionId),
    false,
  );
});

test("GET /session/:sessionId/uploads/:fileId answers 404 on another user's session without acquiring its sandbox", async () => {
  await using h = await harness();
  const sessionId = randomUUID();
  const { url } = receiptSchema.parse(
    await (await upload(h.app, sessionId, { filename: 'pixel.png' })).json(),
  );
  const started = await turn(h.app, sessionId, {
    parts: [{ type: 'text', text: 'Hello' }],
  });
  assert.equal(started.status, 202);
  await h.queue.runNext();

  const response = await request(h.app, new URL(url).pathname, {
    user: 'owner-2',
  });
  const body = await response.text();

  assert.equal(response.status, 404);
  assert.equal(
    errorBodySchema.parse(JSON.parse(body)).cause.code,
    'zukhruf/session-not-found',
  );
  assert.doesNotMatch(body, new RegExp(OWNER));
  assert.deepEqual(
    h.acquisitions.filter((context) => context.userId === 'owner-2'),
    [],
  );
});

test('GET /session/:sessionId/uploads/:fileId serves the bytes to the owner only', async () => {
  await using h = await harness();
  const sessionId = randomUUID();
  const { url } = receiptSchema.parse(
    await (await upload(h.app, sessionId, { filename: 'pixel.png' })).json(),
  );
  const path = new URL(url).pathname;

  const served = await request(h.app, path);
  const head = await request(h.app, path, { method: 'HEAD' });
  const foreign = await request(h.app, path, { user: 'owner-2' });
  const missing = await request(
    h.app,
    `${MOUNT}/session/${sessionId}/uploads/${randomUUID()}.png`,
  );
  const traversal = await request(
    h.app,
    `${MOUNT}/session/${sessionId}/uploads/..%2F..%2Fsecret.png`,
  );

  assert.equal(served.status, 200);
  assert.deepEqual(
    {
      type: served.headers.get('content-type'),
      cache: served.headers.get('cache-control'),
      ranges: served.headers.get('accept-ranges'),
      length: served.headers.get('content-length'),
    },
    {
      type: 'image/png',
      cache: 'private, max-age=31536000, immutable',
      ranges: 'bytes',
      length: String(PNG_PIXEL.byteLength),
    },
  );
  assert.deepEqual(new Uint8Array(await served.arrayBuffer()), PNG_PIXEL);
  assert.equal(head.status, 200);
  assert.equal(
    head.headers.get('content-length'),
    String(PNG_PIXEL.byteLength),
  );
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  for (const response of [foreign, missing, traversal]) {
    assert.equal(response.status, 404);
    assert.equal(
      errorBodySchema.parse(await response.json()).cause.code,
      'zukhruf/upload-not-found',
    );
  }
});

test('GET /session/:sessionId/uploads/:fileId honours single byte ranges so media elements can seek', async () => {
  await using h = await harness();
  const sessionId = randomUUID();
  const { url } = receiptSchema.parse(
    await (
      await upload(h.app, sessionId, {
        body: MP4_HEADER,
        contentType: 'video/mp4',
        filename: 'clip.mp4',
      })
    ).json(),
  );
  const path = new URL(url).pathname;
  const total = MP4_HEADER.byteLength;

  const prefix = await request(h.app, path, {
    headers: { range: 'bytes=0-3' },
  });
  const suffix = await request(h.app, path, { headers: { range: 'bytes=-4' } });
  const open = await request(h.app, path, { headers: { range: 'bytes=20-' } });
  const beyond = await request(h.app, path, {
    headers: { range: `bytes=${total}-` },
  });
  const multi = await request(h.app, path, {
    headers: { range: 'bytes=0-1,4-5' },
  });

  assert.deepEqual(
    {
      status: prefix.status,
      range: prefix.headers.get('content-range'),
      length: prefix.headers.get('content-length'),
      type: prefix.headers.get('content-type'),
      body: new Uint8Array(await prefix.arrayBuffer()),
    },
    {
      status: 206,
      range: `bytes 0-3/${total}`,
      length: '4',
      type: 'video/mp4',
      body: MP4_HEADER.subarray(0, 4),
    },
  );
  assert.equal(
    suffix.headers.get('content-range'),
    `bytes ${total - 4}-${total - 1}/${total}`,
  );
  assert.deepEqual(
    new Uint8Array(await suffix.arrayBuffer()),
    MP4_HEADER.subarray(total - 4),
  );
  assert.equal(
    open.headers.get('content-range'),
    `bytes 20-${total - 1}/${total}`,
  );
  assert.deepEqual(
    new Uint8Array(await open.arrayBuffer()),
    MP4_HEADER.subarray(20),
  );
  for (const response of [beyond, multi]) {
    assert.equal(response.status, 416);
    assert.equal(response.headers.get('content-range'), `bytes */${total}`);
  }
});

test('POST /session/:sessionId/uploads rejects anything but a supported media type', async () => {
  await using h = await harness();
  const sessionId = randomUUID();

  const text = await upload(h.app, sessionId, {
    body: 'hello',
    contentType: 'text/plain',
    filename: 'hello.txt',
  });
  const svg = await upload(h.app, sessionId, {
    body: '<svg/>',
    contentType: 'image/svg+xml',
    filename: 'shape.svg',
  });
  const untyped = await request(
    h.app,
    `${MOUNT}/session/${sessionId}/uploads`,
    {
      method: 'POST',
      body: PNG_PIXEL,
      headers: { [UPLOAD_FILENAME_HEADER]: 'pixel.png' },
    },
  );

  for (const response of [text, svg, untyped]) {
    assert.equal(response.status, 415);
    assert.equal(
      errorBodySchema.parse(await response.json()).cause.code,
      'zukhruf/unsupported-media-type',
    );
  }
});

test('uploads() narrowed to the images the model reads advertises only those types, answers 415 to a HEIC, stores a PNG, and speaks only of images to the model', async () => {
  await using h = await harness({
    mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
  });
  const sessionId = randomUUID();

  const discovery = discoverySchema.parse(
    await (await request(h.app, `${MOUNT}/info`)).json(),
  );
  const heic = await upload(h.app, sessionId, {
    body: HEIC_HEADER,
    contentType: 'image/heic',
    filename: 'IMG_0001.HEIC',
  });
  const png = await upload(h.app, sessionId, { filename: 'pixel.png' });
  const receipt = receiptSchema.parse(await png.json());
  await turn(h.app, sessionId, {
    parts: [{ type: 'text', text: 'What is in [Image #1]?' }],
    metadata: { uploads: [receipt] },
  });
  await h.queue.runNext();

  assert.deepEqual(discovery.capabilities.uploads, {
    href: `${MOUNT}/session`,
    mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    maxBytes: MAX_UPLOAD_BYTES,
  });
  assert.deepEqual(
    {
      status: heic.status,
      code: errorBodySchema.parse(await heic.json()).cause.code,
    },
    { status: 415, code: 'zukhruf/unsupported-media-type' },
  );
  assert.equal(png.status, 201);
  assert.equal(receipt.mediaType, 'image/png');
  assert.match(
    promptedUserText(h.model, 0),
    /<system-reminder>The user attached the files listed below for this turn; read images by path with the readFile tool when needed, and \[Image #N\] in the message refers to the Nth listed file\.\n/,
  );
});

void test.each(
  [
    'not a type',
    'image',
    'image /png',
    'image/png, image/jpeg',
    'image/png; foo',
    'image/png; =x',
    'image/png; a="unterminated',
  ],
  (contentType) =>
    test(`POST /session/:sessionId/uploads answers 415 to the malformed Content-Type ${JSON.stringify(contentType)} before the route reads it`, async () => {
      await using h = await harness();
      const sessionId = randomUUID();

      const response = await upload(h.app, sessionId, {
        contentType,
        filename: 'pixel.png',
      });

      assert.deepStrictEqual(
        {
          status: response.status,
          code: errorBodySchema.parse(await response.json()).cause.code,
        },
        { status: 415, code: 'api/unsupported-media-type' },
        contentType,
      );
    }),
);

void test.each(
  [
    'Image/PNG',
    'IMAGE/PNG; Charset=Binary',
    'image/png ; charset=binary',
    'image/png;charset="bin ary"',
    'image/png; a=b; a=c',
  ],
  (contentType) =>
    test(`POST /session/:sessionId/uploads stores the essence of the Content-Type ${JSON.stringify(contentType)} whatever its case and parameters`, async () => {
      await using h = await harness();
      const sessionId = randomUUID();

      const response = await upload(h.app, sessionId, {
        contentType,
        filename: 'pixel.png',
      });

      assert.deepStrictEqual(
        {
          status: response.status,
          mediaType: receiptSchema.parse(await response.json()).mediaType,
        },
        { status: 201, mediaType: 'image/png' },
        contentType,
      );
    }),
);

test('POST /session/:sessionId/uploads reads an empty parameter list as the media type alone', async () => {
  await using h = await harness();
  const sessionId = randomUUID();

  const response = await upload(h.app, sessionId, {
    contentType: 'image/png;',
    filename: 'pixel.png',
  });

  assert.deepStrictEqual(
    {
      status: response.status,
      mediaType: receiptSchema.parse(await response.json()).mediaType,
    },
    { status: 201, mediaType: 'image/png' },
  );
});

test('POST /session/:sessionId/uploads rejects declared and streamed oversized bodies', async () => {
  await using h = await harness();
  const sessionId = randomUUID();
  const body = new Uint8Array(MAX_UPLOAD_BYTES + 1);
  const streamed = await upload(h.app, sessionId, {
    body,
    filename: 'large.png',
  });
  const declared = await request(
    h.app,
    `${MOUNT}/session/${sessionId}/uploads`,
    {
      method: 'POST',
      body,
      headers: {
        'content-length': String(body.byteLength),
        'content-type': 'image/png',
        [UPLOAD_FILENAME_HEADER]: 'large.png',
      },
    },
  );

  for (const response of [streamed, declared]) {
    assert.equal(response.status, 413);
    assert.equal(
      errorBodySchema.parse(await response.json()).cause.code,
      'api/payload-too-large',
    );
  }
  assert.equal(
    await sessionDirectoryExists(h.environment, OWNER, sessionId),
    false,
  );
});

test('POST /session/:sessionId accepts any well-formed user message, https file parts included, since nothing resolves URLs into the prompt', async () => {
  await using h = await harness();
  const sessionId = randomUUID();

  const response = await turn(h.app, sessionId, {
    parts: [
      {
        type: 'file',
        mediaType: 'image/png',
        url: 'https://example.com/screen.png',
      },
      { type: 'text', text: 'What is in this image?' },
    ],
  });

  assert.equal(response.status, 202);
  assert.equal(h.queue.turns.length, 1);
});

test('receipts under message.metadata.uploads reach the model as a reminder listing only this session own sandbox paths', async () => {
  await using h = await harness();
  const sessionId = randomUUID();
  const receipt = receiptSchema.parse(
    await (await upload(h.app, sessionId, { filename: 'pixel.png' })).json(),
  );
  const fileId = posix.basename(receipt.path);
  const outsideDirectory = {
    path: '/etc/passwd',
    name: 'passwd',
    mediaType: 'text/plain',
    size: 1,
  };
  const otherOwner = {
    ...receipt,
    path: `${UPLOAD_DIRECTORY}/owner-2/${sessionId}/${fileId}`,
  };
  const otherSession = {
    ...receipt,
    path: `${UPLOAD_DIRECTORY}/${OWNER}/${randomUUID()}/${fileId}`,
  };
  const traversal = {
    ...receipt,
    path: `${UPLOAD_DIRECTORY}/${OWNER}/${sessionId}/../../../secret.png`,
  };
  const withoutSize = {
    path: receipt.path,
    name: receipt.name,
    mediaType: receipt.mediaType,
  };

  const clip = receiptSchema.parse(
    await (
      await upload(h.app, sessionId, {
        body: MP4_HEADER,
        contentType: 'video/mp4',
        filename: 'clip.mp4',
      })
    ).json(),
  );

  const attached = await turn(h.app, sessionId, {
    parts: [{ type: 'text', text: 'What is in [Image #1] and [Video #2]?' }],
    metadata: {
      uploads: [
        outsideDirectory,
        receipt,
        otherOwner,
        otherSession,
        traversal,
        withoutSize,
        clip,
      ],
    },
  });
  assert.equal(attached.status, 202);
  await h.queue.runNext();
  const attachedText = promptedUserText(h.model, 0);
  const plain = await turn(h.app, sessionId, {
    parts: [{ type: 'text', text: 'Thanks' }],
  });
  assert.equal(plain.status, 202);
  await h.queue.runNext();
  const plainText = promptedUserText(h.model, 1);

  assert.match(attachedText, /^What is in \[Image #1\] and \[Video #2\]\?\n/);
  const reminder = /<system-reminder>(?<body>[\s\S]*)<\/system-reminder>/.exec(
    attachedText,
  )?.groups?.body;
  assert.equal(
    reminder,
    [
      'The user attached the files listed below for this turn; read images by path with the readFile tool when needed (convert HEIC and extract video frames with sandbox commands first), and [Image #N], [Video #N], or [Audio #N] in the message refers to the Nth listed file.',
      `- ${receipt.path} (pixel.png, image/png, ${PNG_PIXEL.byteLength} bytes)`,
      `- ${clip.path} (clip.mp4, video/mp4, ${MP4_HEADER.byteLength} bytes)`,
    ].join('\n'),
  );
  assert.equal(plainText, 'Thanks');
});

test('publish_upload adopts a file the agent rendered into the session and the GET route serves it', async () => {
  const sessionId = randomUUID();
  const scope = `${UPLOAD_DIRECTORY}/${OWNER}/${sessionId}`;
  const rendered = `${scope}/render/reel.mp4`;
  await using h = await harness({
    script: [
      toolCallChunks('publish_upload', {
        path: rendered,
        name: 'Highlight reel',
      }),
      textChunks('Published.'),
    ],
  });
  await writeSandboxFile(
    h.environment,
    { chatId: sessionId, userId: OWNER },
    rendered,
    MP4_HEADER,
  );

  const response = await turn(h.app, sessionId, {
    parts: [{ type: 'text', text: 'Publish the reel.' }],
  });
  assert.equal(response.status, 202);
  await h.queue.runNext();

  assert.equal(h.model.doStreamCalls.length, 2);
  const result = h.model.doStreamCalls[1]?.prompt
    .flatMap((message) => (message.role === 'tool' ? message.content : []))
    .find(
      (part) =>
        part.type === 'tool-result' && part.toolName === 'publish_upload',
    );
  assert.strictEqual(result?.type, 'tool-result');
  assert.strictEqual(result.output.type, 'json');
  const published = publishedUploadSchema.parse(result.output.value);
  const fileId = published.fileId;
  assert.match(fileId, /^[0-9a-f-]{36}\.mp4$/);
  assert.deepEqual(published, {
    fileId,
    path: `${scope}/${fileId}`,
    mediaType: 'video/mp4',
    name: 'Highlight reel',
    href: `/session/${sessionId}/uploads/${fileId}`,
    url: `${PUBLIC_URL}/session/${sessionId}/uploads/${fileId}`,
  });
  assert.deepEqual(
    await storedBytes(h.environment, OWNER, sessionId, fileId),
    MP4_HEADER,
  );
  const served = await request(h.app, new URL(published.url ?? '').pathname, {
    headers: { range: 'bytes=0-7' },
  });
  assert.equal(served.status, 206);
  assert.deepEqual(
    new Uint8Array(await served.arrayBuffer()),
    MP4_HEADER.subarray(0, 8),
  );

  const again = await h.uploads.publish(
    { userId: OWNER, sessionId },
    { path: published.path },
  );
  assert.equal(again.fileId, fileId);
  await assert.rejects(
    h.uploads.publish({ userId: OWNER, sessionId }, { path: '/etc/passwd' }),
    /outside this session's uploads directory/,
  );
  await writeSandboxFile(
    h.environment,
    { chatId: sessionId, userId: OWNER },
    `${scope}/render/tool.exe`,
    MP4_HEADER,
  );
  await assert.rejects(
    h.uploads.publish(
      { userId: OWNER, sessionId },
      { path: `${scope}/render/tool.exe` },
    ),
    /unsupported file extension "exe"/,
  );
  await assert.rejects(
    h.uploads.publish(
      { userId: OWNER, sessionId },
      { path: `${scope}/render/missing.mp4` },
    ),
    /does not exist in the sandbox/,
  );
  await assert.rejects(
    h.uploads.publish({ userId: 'owner-2', sessionId }, { path: rendered }),
    /outside this session's uploads directory/,
  );
});

function archive(
  app: Hono<HttpEnv>,
  sessionId: string,
  verb: 'archive' | 'unarchive',
) {
  return request(app, `${MOUNT}/session/${sessionId}/${verb}`, {
    method: 'POST',
  });
}

/** The file names below the session's uploads directory, read through a fresh open of its sandbox. */
async function storedFileIds(
  environment: SandboxEnvironment,
  userId: string,
  sessionId: string,
): Promise<string[]> {
  await using sandbox = await environment.open({ chatId: sessionId, userId });
  const listed = await sandbox.run({
    command: `ls -1 ${UPLOAD_DIRECTORY}/${userId}/${sessionId}`,
  });
  assert.equal(listed.exitCode, 0, listed.stderr);
  return listed.stdout.split('\n').filter(Boolean).sort();
}

void test.each(storages, ({ name, open }) =>
  test(`${name}: an archived session refuses POST /session/:sessionId/uploads with 409 session-archived and writes nothing, keeps serving a file uploaded before the archive, and takes uploads again once unarchived`, async () => {
    await using h = await harness({ storage: open });
    const sessionId = randomUUID();
    await h.runtime.createSession({ chatId: sessionId, userId: OWNER });
    const before = receiptSchema.parse(
      await (await upload(h.app, sessionId, { filename: 'before.png' })).json(),
    );
    assert.equal((await archive(h.app, sessionId, 'archive')).status, 204);

    const refused = await upload(h.app, sessionId, {
      body: MP4_HEADER,
      contentType: 'video/mp4',
      filename: 'while-archived.mp4',
    });
    const served = await request(h.app, new URL(before.url).pathname);
    const refusedBody = errorBodySchema.safeParse(await refused.json());
    const servedBytes = new Uint8Array(await served.arrayBuffer());
    assert.equal((await archive(h.app, sessionId, 'unarchive')).status, 200);
    const afterUnarchive = await storedFileIds(h.environment, OWNER, sessionId);
    const accepted = await upload(h.app, sessionId, {
      filename: 'after.png',
    });
    const after = receiptSchema.parse(await accepted.json());

    assert.deepEqual(
      {
        status: refused.status,
        cache: refused.headers.get('cache-control'),
        code: refusedBody.data?.cause.code,
      },
      { status: 409, cache: 'no-store', code: 'zukhruf/session-archived' },
    );
    assert.equal(served.status, 200);
    assert.deepEqual(servedBytes, PNG_PIXEL);
    assert.deepEqual(afterUnarchive, [posix.basename(before.path)]);
    assert.equal(accepted.status, 201);
    assert.deepEqual(
      await storedBytes(
        h.environment,
        OWNER,
        sessionId,
        posix.basename(after.path),
      ),
      PNG_PIXEL,
    );
  }),
);
