import type { LanguageModelV4Prompt } from '@ai-sdk/provider';
import { TemporaryFiles } from '@zukhruf/fs';
import { waitFor } from '@zukhruf/testing/async';
import { DockerTestbed } from '@zukhruf/testing/docker';
import type { UIMessage } from 'ai';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';

import { buildEveApp, worldDatabase } from '@deepagents/eve-testing';
import {
  UPLOAD_MEDIA_TYPES,
  type UploadReceipt,
} from '@deepagents/eve/uploads';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

import {
  credentials,
  fixture,
  newSessions,
  parsePrompts,
  worldEnv,
} from '../src/testing/eve-app.fixture.ts';
import {
  eveClient,
  mirrorPool,
  openMirror,
} from '../src/testing/mirror-host.fixture.ts';
import {
  heldWrites,
  killedWithConnections,
  lockWaiters,
} from '../src/testing/postgres-locks.fixture.ts';

const UPLOAD_DIRECTORY = '/workspace/uploads';
const MAX_UPLOAD_BYTES = 4096;
const UPLOAD_FILENAME_HEADER = 'x-upload-filename';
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

const testbed = new DockerTestbed({ environment: process.env });

const errorSchema = z.looseObject({
  cause: z.looseObject({ code: z.string() }),
});
const discoverySchema = z.looseObject({
  capabilities: z.record(z.string(), z.unknown()),
});
const receiptSchema = z.strictObject({
  path: z.string(),
  name: z.string(),
  mediaType: z.enum(UPLOAD_MEDIA_TYPES),
  size: z.number(),
  url: z.string(),
}) satisfies z.ZodType<UploadReceipt>;

type User = 'grace' | 'mallory';

/** The basic credentials of a person the channel admits, as `httpBasic` names them. */
function basic(user: User) {
  return `Basic ${Buffer.from(`${user}:${credentials.password}`).toString('base64')}`;
}

/**
 * A real eve app on the Postgres world with the deepagents channel and its
 * uploads, the sessions' sandboxes in Docker under a namespace of the test's
 * own, and the mirror's leader in the eve process. Disposal stops the app,
 * drops its database and removes the namespace's containers. Its Docker
 * helpers copy `sandbox.integration.test.ts`'s and its app the channel
 * test's `served`.
 */
async function served(
  signal: AbortSignal,
  options: {
    readonly mediaTypes?: readonly string[];
    /** The sessions' sandbox idle window, eve's `idleTimeoutMs`; eve's 5 minutes when omitted. */
    readonly idleTimeoutMs?: number;
  } = {},
) {
  const resources = new AsyncDisposableStack();
  try {
    const { Labels } = await testbed.defaults();
    const namespace = `eve-test-${randomUUID()}`;
    resources.defer(() => removeNamespace(namespace));
    const prompts = resources.use(
      await new TemporaryFiles().directory('eve-prompts-'),
    );
    const promptsFile = join(prompts.path, 'prompts.jsonl');
    await writeFile(promptsFile, '');
    const database = resources.use(await worldDatabase(signal));
    const pool = resources.use(await mirrorPool(database.connectionString));
    const env = {
      ...worldEnv(database.connectionString, {}),
      TEST_PROMPTS_FILE: promptsFile,
      TEST_SANDBOX_NAMESPACE: namespace,
      TEST_SANDBOX_LABELS: JSON.stringify(Labels),
      ...(options.mediaTypes === undefined
        ? {}
        : { TEST_UPLOAD_MEDIA_TYPES: JSON.stringify(options.mediaTypes) }),
      ...(options.idleTimeoutMs === undefined
        ? {}
        : { TEST_SANDBOX_IDLE_MS: String(options.idleTimeoutMs) }),
    };
    const app = resources.use(
      await buildEveApp(
        fixture(
          'regenerate-fixture',
          'channel-fixture',
          'uploads-fixture',
          'mirror-leader-fixture',
        ),
        { env, skipSandboxPrewarm: false, signal },
      ),
    );
    const eve = resources.use(await app.serve(env, signal));
    const mirror = resources.use(await openMirror(pool, eveClient(eve.origin)));
    const environment = new DockerSandboxEnvironment({
      namespace,
      container: { Labels },
    });
    const moved = resources.move();
    return {
      origin: eve.origin,
      eve,
      pool,
      mirror,
      /** Starts the built app again on the same port, for a test that killed `eve`. */
      restart: () =>
        app
          .command(eve.port, env)
          .start({ ready: { line: /Listening on/ }, signal }),
      /** The files below the conversation's uploads directory, read through a fresh open of its session's sandbox. */
      async stored(
        user: User,
        chatId: string,
      ): Promise<Map<string, Uint8Array>> {
        const { sessionId } = await mirror.session({ chatId, userId: user });
        await using sandbox = await environment.open({
          chatId: sessionId,
          userId: user,
        });
        const scope = `${UPLOAD_DIRECTORY}/${user}/${chatId}`;
        const listed = await sandbox.run({
          command: `ls -1 ${scope} 2>/dev/null || true`,
        });
        const files = new Map<string, Uint8Array>();
        for (const name of listed.stdout.split('\n').filter(Boolean)) {
          const bytes = await sandbox.readBinaryFile({
            path: `${scope}/${name}`,
          });
          assert.ok(bytes, `expected the stored file ${name}`);
          files.set(name, new Uint8Array(bytes));
        }
        return files;
      },
      /** Removes the conversation's session sandbox, as eve's session end does. */
      async delete(user: User, chatId: string): Promise<void> {
        const { sessionId } = await mirror.session({ chatId, userId: user });
        await environment.delete({ chatId: sessionId, userId: user });
      },
      /** The state of the conversation's session sandbox, and when the engine last started it. */
      async sandbox(user: User, chatId: string) {
        const { sessionId } = await mirror.session({ chatId, userId: user });
        const containers = (await chatContainers(namespace)).filter(
          ({ Labels: labels }) =>
            labels?.['deepagents.sandbox.chat'] === sessionId,
        );
        const summary = containers.at(0);
        assert.ok(summary, `session ${sessionId} must have a sandbox`);
        assert.ok(summary.Id);
        assert.deepEqual(containers.slice(1), []);
        const client = await testbed.client();
        const found = await client.containers.find(summary.Id);
        assert.ok(found, `container ${summary.Id} must exist`);
        const { State } = await found.inspect();
        return { status: State?.Status, startedAt: State?.StartedAt };
      },
      /**
       * The session sandbox's state once eve's idle stop has stopped it. eve
       * idle-stops it only after its prewarm settles, so no prewarm still in
       * flight starts it again later, as one can after a stop of the test's
       * own (#9022).
       */
      async idleStopped(user: User, chatId: string) {
        return waitFor(
          async () => {
            const sandbox = await this.sandbox(user, chatId);
            assert.equal(sandbox.status, 'exited');
            return sandbox;
          },
          { signal },
        );
      },
      /**
       * Resolves once an idle window that began after every earlier act has
       * ended: a new session's upload starts its sandbox, and eve's idle stop
       * then stops it.
       */
      async idleWindowEnded(user: User): Promise<void> {
        const witness = randomUUID();
        await received(
          await upload(eve.origin, witness, {
            filename: 'witness.png',
            user,
          }),
        );
        await this.idleStopped(user, witness);
      },
      /** The chat each container of the test's namespace holds, with its state. */
      async containers(): Promise<string[]> {
        return (await chatContainers(namespace))
          .map(
            ({ Labels: labels, State }) =>
              `${labels?.['deepagents.sandbox.chat'] ?? ''} ${State ?? ''}`,
          )
          .toSorted();
      },
      /** Every prompt the model read, in order. */
      async prompts(): Promise<LanguageModelV4Prompt[]> {
        return parsePrompts(await readFile(promptsFile, 'utf8'));
      },
      async [Symbol.asyncDispose]() {
        await moved.disposeAsync();
      },
    };
  } catch (error) {
    await resources.disposeAsync();
    throw error;
  }
}

/** The containers that carry the namespace's labels. */
async function chatContainers(namespace: string) {
  const client = await testbed.client();
  return client.containers.list({
    all: true,
    filters: { label: [`deepagents.sandbox.namespace=${namespace}`] },
  });
}

/** Removes every container of the test's namespace, each by its id. */
async function removeNamespace(namespace: string): Promise<void> {
  const client = await testbed.client();
  for (const { Id } of await chatContainers(namespace)) {
    await (await client.containers.find(Id))?.remove({ force: true });
  }
}

function request(
  origin: string,
  path: string,
  init: RequestInit & { readonly user?: User } = {},
) {
  const { user = 'grace', ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set('authorization', basic(user));
  return fetch(`${origin}${path}`, { ...rest, headers });
}

function upload(
  origin: string,
  sessionId: string,
  init: {
    readonly body?: Uint8Array | string;
    readonly contentType?: string;
    readonly filename?: string;
    readonly user?: User;
  } = {},
) {
  const headers: Record<string, string> = {
    'content-type': init.contentType ?? 'image/png',
  };
  if (init.filename !== undefined) {
    headers[UPLOAD_FILENAME_HEADER] = encodeURIComponent(init.filename);
  }
  return request(origin, `/session/${sessionId}/uploads`, {
    method: 'POST',
    body: init.body ?? PNG_PIXEL,
    headers,
    ...(init.user === undefined ? {} : { user: init.user }),
  });
}

async function received(response: Response): Promise<UploadReceipt> {
  assert.equal(response.status, 201, await response.clone().text());
  return receiptSchema.parse(await response.json());
}

async function refused(response: Response) {
  return {
    status: response.status,
    code: errorSchema.parse(await response.json()).cause.code,
  };
}

function turn(
  origin: string,
  sessionId: string,
  message: Omit<UIMessage, 'id' | 'role'>,
  trigger: 'submit-message' | 'regenerate-message' = 'submit-message',
) {
  return request(origin, `/session/${sessionId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      message: { id: randomUUID(), role: 'user', ...message },
      trigger,
    }),
  });
}

/** The status of each turn the session read lists, in order. */
async function turnStatuses(origin: string, sessionId: string) {
  const response = await request(origin, `/session/${sessionId}`);
  return z
    .looseObject({ turns: z.array(z.looseObject({ status: z.string() })) })
    .parse(await response.json())
    .turns.map((each) => each.status);
}

/** The texts of the prompt's user messages, each message's parts joined by newlines. */
function userTexts(prompt: LanguageModelV4Prompt): string[] {
  return prompt.flatMap((message) =>
    message.role === 'user'
      ? [
          message.content
            .flatMap((part) => (part.type === 'text' ? [part.text] : []))
            .join('\n'),
        ]
      : [],
  );
}

test('POST /session/:sessionId/uploads stores each media type in the conversation sandbox before its first message and answers a receipt naming its sandbox path; /info advertises the capability; GET serves the bytes, HEAD and byte ranges to the owner only', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();

  const discovery = discoverySchema.parse(
    await (await request(app.origin, '/info')).json(),
  );
  const anonymous = await fetch(`${app.origin}/session/${sessionId}/uploads`, {
    method: 'POST',
    body: PNG_PIXEL,
    headers: {
      'content-type': 'image/png',
      [UPLOAD_FILENAME_HEADER]: 'pixel.png',
    },
  });
  const response = await upload(app.origin, sessionId, {
    filename: 'screen shot.png',
  });
  const receipt = await received(response);
  const fileId = posix.basename(new URL(receipt.url).pathname);
  const jpeg = await received(
    await upload(app.origin, sessionId, {
      filename: 'photo.jpg',
      contentType: 'image/jpeg; charset=binary',
    }),
  );
  const others: Array<[string, Uint8Array, string, string]> = [
    ['image/heic', HEIC_HEADER, 'IMG_0001.HEIC', '.heic'],
    ['video/mp4', MP4_HEADER, 'clip.mp4', '.mp4'],
    ['video/quicktime', MP4_HEADER, 'IMG_0002.MOV', '.mov'],
    ['audio/mpeg', MP3_HEADER, 'track.mp3', '.mp3'],
    ['audio/mp4', MP4_HEADER, 'voice.m4a', '.m4a'],
  ];
  const receipts: UploadReceipt[] = [];
  for (const [contentType, body, filename] of others) {
    receipts.push(
      await received(
        await upload(app.origin, sessionId, { body, contentType, filename }),
      ),
    );
  }
  const stored = await app.stored('grace', sessionId);

  assert.deepEqual(discovery.capabilities.uploads, {
    href: '/session',
    mediaTypes: [...UPLOAD_MEDIA_TYPES],
    maxBytes: MAX_UPLOAD_BYTES,
  });
  assert.equal(anonymous.status, 401);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(receipt, {
    path: `${UPLOAD_DIRECTORY}/grace/${sessionId}/${fileId}`,
    name: 'screen shot.png',
    mediaType: 'image/png',
    size: PNG_PIXEL.byteLength,
    url: `${app.origin}/session/${sessionId}/uploads/${fileId}`,
  });
  assert.equal(jpeg.mediaType, 'image/jpeg');
  assert.match(jpeg.path, /\.jpg$/);
  assert.deepEqual(stored.get(fileId), PNG_PIXEL);
  assert.deepEqual(
    receipts.map(({ mediaType, name, size, path }) => ({
      mediaType,
      name,
      size,
      extension: posix.extname(path),
      body: stored.get(posix.basename(path)),
    })),
    others.map(([mediaType, body, name, extension]) => ({
      mediaType,
      name,
      size: body.byteLength,
      extension,
      body,
    })),
  );

  const path = new URL(receipt.url).pathname;
  const served200 = await request(app.origin, path);
  const head = await request(app.origin, path, { method: 'HEAD' });
  const foreign = await request(app.origin, path, { user: 'mallory' });
  const missing = await request(
    app.origin,
    `/session/${sessionId}/uploads/${randomUUID()}.png`,
  );
  const traversal = await request(
    app.origin,
    `/session/${sessionId}/uploads/..%2F..%2Fsecret.png`,
  );

  assert.equal(served200.status, 200);
  assert.deepEqual(
    {
      type: served200.headers.get('content-type'),
      cache: served200.headers.get('cache-control'),
      ranges: served200.headers.get('accept-ranges'),
      length: served200.headers.get('content-length'),
    },
    {
      type: 'image/png',
      cache: 'private, max-age=31536000, immutable',
      ranges: 'bytes',
      length: String(PNG_PIXEL.byteLength),
    },
  );
  assert.deepEqual(new Uint8Array(await served200.arrayBuffer()), PNG_PIXEL);
  assert.equal(head.status, 200);
  assert.equal(
    head.headers.get('content-length'),
    String(PNG_PIXEL.byteLength),
  );
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.deepEqual(await refused(foreign), {
    status: 404,
    code: 'zukhruf/session-not-found',
  });
  const notFound = { status: 404, code: 'zukhruf/upload-not-found' };
  assert.deepEqual(await refused(missing), notFound);
  assert.deepEqual(await refused(traversal), notFound);

  const clip = receipts.at(1);
  assert.ok(clip);
  const clipPath = new URL(clip.url).pathname;
  const total = MP4_HEADER.byteLength;
  const prefix = await request(app.origin, clipPath, {
    headers: { range: 'bytes=0-3' },
  });
  const suffix = await request(app.origin, clipPath, {
    headers: { range: 'bytes=-4' },
  });
  const open = await request(app.origin, clipPath, {
    headers: { range: 'bytes=20-' },
  });
  const beyond = await request(app.origin, clipPath, {
    headers: { range: `bytes=${total}-` },
  });
  const multi = await request(app.origin, clipPath, {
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
  assert.equal(beyond.status, 416);
  assert.equal(beyond.headers.get('content-range'), `bytes */${total}`);
  assert.equal(multi.status, 416);
  assert.equal(multi.headers.get('content-range'), `bytes */${total}`);
});

test('POST /session/:sessionId/uploads refuses a missing or malformed file name with 400, an unsupported or malformed media type with 415 and an oversized body with 413, before it starts a session or stores a byte; any Content-Type case and parameters store its essence', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();

  const missingName = await upload(app.origin, sessionId);
  const malformedName = await request(
    app.origin,
    `/session/${sessionId}/uploads`,
    {
      method: 'POST',
      body: PNG_PIXEL,
      headers: {
        'content-type': 'image/png',
        [UPLOAD_FILENAME_HEADER]: '%E0%A4%A',
      },
    },
  );
  const unsupported = [
    await upload(app.origin, sessionId, {
      body: 'hello',
      contentType: 'text/plain',
      filename: 'hello.txt',
    }),
    await upload(app.origin, sessionId, {
      body: '<svg/>',
      contentType: 'image/svg+xml',
      filename: 'shape.svg',
    }),
    await request(app.origin, `/session/${sessionId}/uploads`, {
      method: 'POST',
      body: PNG_PIXEL,
      headers: { [UPLOAD_FILENAME_HEADER]: 'pixel.png' },
    }),
  ];
  const malformedTypes = [
    'not a type',
    'image',
    'image /png',
    'image/png, image/jpeg',
    'image/png; foo',
    'image/png; =x',
    'image/png; a="unterminated',
  ];
  const malformed = [];
  for (const contentType of malformedTypes) {
    malformed.push(
      await refused(
        await upload(app.origin, sessionId, {
          contentType,
          filename: 'pixel.png',
        }),
      ),
    );
  }
  const oversized = new Uint8Array(MAX_UPLOAD_BYTES + 1);
  const streamed = await upload(app.origin, sessionId, {
    body: oversized,
    filename: 'large.png',
  });
  const declared = await request(app.origin, `/session/${sessionId}/uploads`, {
    method: 'POST',
    body: oversized,
    headers: {
      'content-length': String(oversized.byteLength),
      'content-type': 'image/png',
      [UPLOAD_FILENAME_HEADER]: 'large.png',
    },
  });
  const history = await (await request(app.origin, '/history')).json();
  const containers = await app.containers();

  const invalid = { status: 400, code: 'api/validation-failed' };
  assert.deepEqual(await refused(missingName), invalid);
  assert.deepEqual(await refused(malformedName), invalid);
  const refusedType = { status: 415, code: 'zukhruf/unsupported-media-type' };
  assert.deepEqual(
    await Promise.all(unsupported.map((response) => refused(response))),
    [refusedType, refusedType, refusedType],
  );
  assert.deepEqual(
    malformed,
    malformedTypes.map(() => ({
      status: 415,
      code: 'api/unsupported-media-type',
    })),
  );
  const tooLarge = { status: 413, code: 'api/payload-too-large' };
  assert.deepEqual(await refused(streamed), tooLarge);
  assert.deepEqual(await refused(declared), tooLarge);
  assert.deepEqual(history, []);
  assert.deepEqual(containers, []);

  const essences = [];
  for (const contentType of [
    'Image/PNG',
    'IMAGE/PNG; Charset=Binary',
    'image/png ; charset=binary',
    'image/png;charset="bin ary"',
    'image/png; a=b; a=c',
    'image/png;',
  ]) {
    const response = await upload(app.origin, sessionId, {
      contentType,
      filename: 'pixel.png',
    });
    essences.push({
      contentType,
      status: response.status,
      mediaType: receiptSchema.parse(await response.json()).mediaType,
    });
  }
  assert.deepEqual(
    essences.map(({ contentType }) => ({
      contentType,
      status: 201,
      mediaType: 'image/png',
    })),
    essences,
  );
});

test('receipts under message.metadata.uploads reach the model as a reminder listing only the conversation own sandbox paths, ahead of the message; a message without them gets none; the session read keeps the message without the reminder', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const receipt = await received(
    await upload(app.origin, sessionId, { filename: 'pixel.png' }),
  );
  const fileId = posix.basename(receipt.path);
  const clip = await received(
    await upload(app.origin, sessionId, {
      body: MP4_HEADER,
      contentType: 'video/mp4',
      filename: 'clip.mp4',
    }),
  );
  const attachments = [
    { path: '/etc/passwd', name: 'passwd', mediaType: 'text/plain', size: 1 },
    receipt,
    { ...receipt, path: `${UPLOAD_DIRECTORY}/mallory/${sessionId}/${fileId}` },
    {
      ...receipt,
      path: `${UPLOAD_DIRECTORY}/grace/${randomUUID()}/${fileId}`,
    },
    {
      ...receipt,
      path: `${UPLOAD_DIRECTORY}/grace/${sessionId}/../../../secret.png`,
    },
    { path: receipt.path, name: receipt.name, mediaType: receipt.mediaType },
    clip,
  ];

  const attached = await turn(app.origin, sessionId, {
    parts: [{ type: 'text', text: 'What is in [Image #1] and [Video #2]?' }],
    metadata: { uploads: attachments },
  });
  assert.equal(attached.status, 202, await attached.clone().text());
  await waitFor(async () => assert.equal((await app.prompts()).length, 1), {
    signal: t.signal,
  });
  const plain = await turn(app.origin, sessionId, {
    parts: [{ type: 'text', text: 'Thanks' }],
  });
  assert.equal(plain.status, 202, await plain.clone().text());
  const asked = await waitFor(
    async () => {
      const prompts = await app.prompts();
      assert.equal(prompts.length, 2);
      return prompts;
    },
    { signal: t.signal },
  );
  const first = asked.at(0);
  const second = asked.at(1);
  assert.ok(first);
  assert.ok(second);
  const read = await waitFor(
    async () => {
      const response = await request(app.origin, `/session/${sessionId}`);
      const body = z
        .looseObject({ messages: z.array(z.custom<UIMessage>()) })
        .parse(await response.json());
      assert.equal(
        body.messages.filter((message) => message.role === 'user').length,
        2,
      );
      return body;
    },
    { signal: t.signal },
  );

  const reminder = [
    '<system-reminder>The user attached the files listed below for this turn; read images by path with the read_file tool when needed (convert HEIC and extract video frames with sandbox commands first), and [Image #N], [Video #N], or [Audio #N] in the message refers to the Nth listed file.',
    `- ${receipt.path} (pixel.png, image/png, ${PNG_PIXEL.byteLength} bytes)`,
    `- ${clip.path} (clip.mp4, video/mp4, ${MP4_HEADER.byteLength} bytes)</system-reminder>`,
  ].join('\n');
  assert.deepEqual(userTexts(first).slice(-2), [
    reminder,
    'What is in [Image #1] and [Video #2]?',
  ]);
  assert.deepEqual(userTexts(second).slice(-1), ['Thanks']);
  assert.equal(
    userTexts(second).filter((text) => text.includes('<system-reminder>'))
      .length,
    1,
  );
  assert.deepEqual(
    read.messages
      .filter((message) => message.role === 'user')
      .map((message) =>
        message.parts.flatMap((part) =>
          part.type === 'text' ? [part.text] : [],
        ),
      ),
    [['What is in [Image #1] and [Video #2]?'], ['Thanks']],
  );
});

test('the session read gives a user message the metadata.uploads it was sent with, so a reload still shows its attachments; a message sent without them reads back with no metadata', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const receipt = await received(
    await upload(app.origin, sessionId, { filename: 'pixel.png' }),
  );

  const attached = await turn(app.origin, sessionId, {
    parts: [{ type: 'text', text: 'What is in [Image #1]?' }],
    metadata: { uploads: [receipt] },
  });
  assert.equal(attached.status, 202, await attached.clone().text());
  await waitFor(async () => assert.equal((await app.prompts()).length, 1), {
    signal: t.signal,
  });
  const plain = await turn(app.origin, sessionId, {
    parts: [{ type: 'text', text: 'Thanks' }],
  });
  assert.equal(plain.status, 202, await plain.clone().text());
  const users = await waitFor(
    async () => {
      const response = await request(app.origin, `/session/${sessionId}`);
      const body = z
        .looseObject({ messages: z.array(z.custom<UIMessage>()) })
        .parse(await response.json());
      const messages = body.messages.filter(
        (message) => message.role === 'user',
      );
      assert.equal(messages.length, 2);
      return messages;
    },
    { signal: t.signal },
  );

  assert.deepEqual(
    users.map((message) => message.metadata),
    [{ uploads: [receipt] }, undefined],
  );
});

test('uploads narrowed to the images the model reads advertise only those types, answer 415 to a HEIC, store a PNG, and speak only of images to the model', async (t) => {
  const mediaTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
  await using app = await served(t.signal, { mediaTypes });
  const sessionId = randomUUID();

  const discovery = discoverySchema.parse(
    await (await request(app.origin, '/info')).json(),
  );
  const heic = await upload(app.origin, sessionId, {
    body: HEIC_HEADER,
    contentType: 'image/heic',
    filename: 'IMG_0001.HEIC',
  });
  const receipt = await received(
    await upload(app.origin, sessionId, { filename: 'pixel.png' }),
  );
  const sent = await turn(app.origin, sessionId, {
    parts: [{ type: 'text', text: 'What is in [Image #1]?' }],
    metadata: { uploads: [receipt] },
  });
  assert.equal(sent.status, 202, await sent.clone().text());
  const asked = await waitFor(
    async () => {
      const prompts = await app.prompts();
      assert.equal(prompts.length, 1);
      return prompts;
    },
    { signal: t.signal },
  );
  const prompt = asked.at(0);
  assert.ok(prompt);

  assert.deepEqual(discovery.capabilities.uploads, {
    href: '/session',
    mediaTypes,
    maxBytes: MAX_UPLOAD_BYTES,
  });
  assert.deepEqual(await refused(heic), {
    status: 415,
    code: 'zukhruf/unsupported-media-type',
  });
  assert.equal(receipt.mediaType, 'image/png');
  assert.match(
    userTexts(prompt).join('\n'),
    /<system-reminder>The user attached the files listed below for this turn; read images by path with the read_file tool when needed, and \[Image #N\] in the message refers to the Nth listed file\.\n/,
  );
});

test("an upload to another user's chat id answers 404, stores nothing and leaves no sandbox behind, and GET answers 404 there too", async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const own = await received(
    await upload(app.origin, sessionId, { filename: 'pixel.png' }),
  );
  // eve's prewarm starts the new session's sandbox after the upload answers.
  await waitFor(
    async () =>
      assert.equal((await app.sandbox('grace', sessionId)).status, 'running'),
    { signal: t.signal },
  );
  const containers = await app.containers();

  const foreign = await upload(app.origin, sessionId, {
    filename: 'pixel.png',
    user: 'mallory',
  });
  const foreignBody = await foreign.text();
  const read = await request(app.origin, new URL(own.url).pathname, {
    user: 'mallory',
  });
  const readBody = await read.text();

  assert.deepEqual(
    {
      status: foreign.status,
      code: errorSchema.parse(JSON.parse(foreignBody)).cause.code,
    },
    { status: 404, code: 'zukhruf/session-not-found' },
  );
  assert.doesNotMatch(foreignBody, /grace/);
  assert.deepEqual(
    {
      status: read.status,
      code: errorSchema.parse(JSON.parse(readBody)).cause.code,
    },
    { status: 404, code: 'zukhruf/session-not-found' },
  );
  assert.doesNotMatch(readBody, /grace/);
  // eve starts a sandbox for the session it makes at the caller's own
  // address, and deletes it once the refused registration ends that session.
  await waitFor(
    async () => assert.deepEqual(await app.containers(), containers),
    { signal: t.signal },
  );
});

test('a file read of a session whose sandbox is gone answers 404 upload-not-found and creates no sandbox', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const own = await received(
    await upload(app.origin, sessionId, { filename: 'pixel.png' }),
  );
  // eve's prewarm starts the new session's sandbox after the upload answers.
  await waitFor(
    async () =>
      assert.equal((await app.sandbox('grace', sessionId)).status, 'running'),
    { signal: t.signal },
  );
  await app.delete('grace', sessionId);

  const read = await refused(
    await request(app.origin, new URL(own.url).pathname),
  );

  assert.deepEqual(read, { status: 404, code: 'zukhruf/upload-not-found' });
  assert.deepEqual(await app.containers(), []);
});

test('an archived session refuses POST /session/:sessionId/uploads with 409 session-archived and writes nothing, keeps serving a file uploaded before the archive, and takes uploads again once unarchived', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const before = await received(
    await upload(app.origin, sessionId, { filename: 'before.png' }),
  );
  const archived = await request(app.origin, `/session/${sessionId}/archive`, {
    method: 'POST',
  });
  assert.equal(archived.status, 204, await archived.clone().text());

  const refusedUpload = await upload(app.origin, sessionId, {
    body: MP4_HEADER,
    contentType: 'video/mp4',
    filename: 'while-archived.mp4',
  });
  const refusedCache = refusedUpload.headers.get('cache-control');
  const refusal = await refused(refusedUpload);
  const servedBefore = await request(app.origin, new URL(before.url).pathname);
  const servedBytes = new Uint8Array(await servedBefore.arrayBuffer());
  const unarchived = await request(
    app.origin,
    `/session/${sessionId}/unarchive`,
    { method: 'POST' },
  );
  assert.equal(unarchived.status, 200, await unarchived.clone().text());
  const afterUnarchive = [...(await app.stored('grace', sessionId)).keys()];
  const after = await received(
    await upload(app.origin, sessionId, { filename: 'after.png' }),
  );

  assert.deepEqual(
    { ...refusal, cache: refusedCache },
    { status: 409, code: 'zukhruf/session-archived', cache: 'no-store' },
  );
  assert.equal(servedBefore.status, 200);
  assert.deepEqual(servedBytes, PNG_PIXEL);
  assert.deepEqual(afterUnarchive, [posix.basename(before.path)]);
  assert.deepEqual(
    (await app.stored('grace', sessionId)).get(posix.basename(after.path)),
    PNG_PIXEL,
  );
});

test('a regenerate sends the message again with the uploads reminder it was first sent with, so the regenerated answer reads the same files', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  const receipt = await received(
    await upload(app.origin, sessionId, { filename: 'pixel.png' }),
  );
  const message = {
    parts: [{ type: 'text' as const, text: 'What is in [Image #1]?' }],
    metadata: { uploads: [receipt] },
  };
  const attached = await turn(app.origin, sessionId, message);
  assert.equal(attached.status, 202, await attached.clone().text());
  await waitFor(
    async () =>
      assert.deepEqual(await turnStatuses(app.origin, sessionId), [
        'completed',
      ]),
    { signal: t.signal },
  );

  const regenerated = await turn(
    app.origin,
    sessionId,
    message,
    'regenerate-message',
  );
  assert.equal(regenerated.status, 202, await regenerated.clone().text());
  const asked = await waitFor(
    async () => {
      const prompts = await app.prompts();
      assert.equal(prompts.length, 2);
      return prompts;
    },
    { signal: t.signal },
  );
  const first = asked.at(0);
  const second = asked.at(1);
  assert.ok(first);
  assert.ok(second);

  const reminder = [
    '<system-reminder>The user attached the files listed below for this turn; read images by path with the read_file tool when needed (convert HEIC and extract video frames with sandbox commands first), and [Image #N], [Video #N], or [Audio #N] in the message refers to the Nth listed file.',
    `- ${receipt.path} (pixel.png, image/png, ${PNG_PIXEL.byteLength} bytes)</system-reminder>`,
  ].join('\n');
  assert.deepEqual(userTexts(first).slice(-2), [
    reminder,
    'What is in [Image #1]?',
  ]);
  assert.deepEqual(userTexts(second), userTexts(first));
});

test('an upload and a file read into a session whose sandbox is stopped never start it, and a turn that opens it reads both files', async (t) => {
  await using app = await served(t.signal, { idleTimeoutMs: 1000 });
  const sessionId = randomUUID();
  const first = await received(
    await upload(app.origin, sessionId, { filename: 'first.png' }),
  );
  const before = await app.idleStopped('grace', sessionId);

  const second = await received(
    await upload(app.origin, sessionId, { filename: 'second.png' }),
  );
  const read = await request(app.origin, new URL(first.url).pathname);
  const readBytes = new Uint8Array(await read.arrayBuffer());
  const after = await app.sandbox('grace', sessionId);

  assert.equal(before.status, 'exited');
  assert.deepEqual(after, before);
  assert.equal(read.status, 200);
  assert.deepEqual(readBytes, PNG_PIXEL);
  const stored = await app.stored('grace', sessionId);
  assert.deepEqual(
    [...stored.keys()].toSorted(),
    [first, second].map(({ path }) => posix.basename(path)).toSorted(),
  );
  assert.deepEqual(stored.get(posix.basename(second.path)), PNG_PIXEL);
});

test('an upload while a turn that never uses the sandbox runs leaves the stopped sandbox stopped once the session is idle', async (t) => {
  await using app = await served(t.signal, { idleTimeoutMs: 1000 });
  const sessionId = randomUUID();
  await received(
    await upload(app.origin, sessionId, { filename: 'first.png' }),
  );
  const before = await app.idleStopped('grace', sessionId);

  const slow = await turn(app.origin, sessionId, {
    parts: [{ type: 'text', text: 'slow' }],
  });
  assert.equal(slow.status, 202, await slow.clone().text());
  await waitFor(async () => assert.equal((await app.prompts()).length, 1), {
    signal: t.signal,
  });
  await received(
    await upload(app.origin, sessionId, { filename: 'during.png' }),
  );
  const duringTurn = await app.sandbox('grace', sessionId);
  await waitFor(
    async () =>
      assert.deepEqual(await turnStatuses(app.origin, sessionId), [
        'completed',
      ]),
    { signal: t.signal },
  );
  await app.idleWindowEnded('grace');

  assert.equal(before.status, 'exited');
  assert.deepEqual(duringTurn, before);
  assert.deepEqual(await app.sandbox('grace', sessionId), before);
});

test("uploads to a brand-new session leave its sandbox to eve: the session's prewarm starts it once and its idle stop stops it, and later uploads and reads never start it again", async (t) => {
  await using app = await served(t.signal, { idleTimeoutMs: 1000 });
  const sessionId = randomUUID();

  const first = await received(
    await upload(app.origin, sessionId, { filename: 'first.png' }),
  );
  const idle = await app.idleStopped('grace', sessionId);
  const second = await received(
    await upload(app.origin, sessionId, { filename: 'second.png' }),
  );
  const read = await request(app.origin, new URL(first.url).pathname);
  const readBytes = new Uint8Array(await read.arrayBuffer());
  await app.idleWindowEnded('grace');

  assert.deepEqual(await app.sandbox('grace', sessionId), idle);
  assert.equal(read.status, 200);
  assert.deepEqual(readBytes, PNG_PIXEL);
  assert.deepEqual(
    [...(await app.stored('grace', sessionId)).keys()].toSorted(),
    [first, second].map(({ path }) => posix.basename(path)).toSorted(),
  );
});

test('an upload and a message to a chat id its owner deleted answer 404 and start no eve session', async (t) => {
  await using app = await served(t.signal);
  const sessionId = randomUUID();
  await received(
    await upload(app.origin, sessionId, { filename: 'pixel.png' }),
  );
  const deleted = await request(app.origin, `/session/${sessionId}`, {
    method: 'DELETE',
  });
  assert.equal(deleted.status, 204, await deleted.clone().text());
  const before = await newSessions(app.pool);

  const uploaded = await refused(
    await upload(app.origin, sessionId, { filename: 'pixel.png' }),
  );
  const asked = await refused(
    await turn(app.origin, sessionId, {
      parts: [{ type: 'text', text: 'hello' }],
    }),
  );

  const absent = { status: 404, code: 'zukhruf/session-not-found' };
  assert.deepStrictEqual(
    { uploaded, asked, started: await newSessions(app.pool, before) },
    { uploaded: absent, asked: absent, started: [] },
  );
});

test("the upload after one whose process died before its chat was registered finishes in the same eve session, or, when another user took the chat id meanwhile, answers 404 and ends the dead upload's session", async (t) => {
  await using app = await served(t.signal);
  const own = randomUUID();
  const taken = randomUUID();
  const send = (chatId: string, user: User) =>
    upload(app.origin, chatId, { filename: 'pixel.png', user });

  let left: string[];
  {
    await using _held = await heldWrites(app.pool, 'eve_mirror_sessions');
    const cut = [send(own, 'grace'), send(taken, 'mallory')].map((answer) =>
      assert.rejects(answer, TypeError),
    );
    left = await waitFor(
      async () => {
        assert.equal(await lockWaiters(app.pool, 'eve-channel'), 2);
        return newSessions(app.pool);
      },
      { signal: t.signal },
    );
    await killedWithConnections(app.eve, app.pool, t.signal);
    await Promise.all(cut);
  }
  assert.equal(left.length, 2);
  await using restarted = await app.restart();
  assert.match(restarted.readyLine, /Listening on/);

  await received(await send(own, 'grace'));
  await received(await send(taken, 'grace'));
  const foreign = await refused(await send(taken, 'mallory'));

  const { sessionId: finished } = await app.mirror.session({
    chatId: own,
    userId: 'grace',
  });
  const { sessionId: takenOver } = await app.mirror.session({
    chatId: taken,
    userId: 'grace',
  });
  assert.deepStrictEqual(
    {
      foreign,
      finishedInTheSameSession: left.includes(finished),
      started: await newSessions(app.pool, left),
    },
    {
      foreign: { status: 404, code: 'zukhruf/session-not-found' },
      finishedInTheSameSession: true,
      started: [takenOver],
    },
  );
  // The 404 comes after eve's end of the session, so nothing is left to wait
  // for. Its stream may hold no `session.ended`: a session whose startup steps
  // died with their process ends when eve cancels its run, which writes no fact.
  const orphan = left.find((sessionId) => sessionId !== finished) ?? '';
  assert.deepStrictEqual(
    await eveClient(app.origin).sessions.attach(orphan).prewarm(),
    { status: 'no_active_session' },
    `the dead upload's session ${orphan} is still active`,
  );
});

test('an upload whose registration loses its database connection answers 500 and leaves its eve session open, and the next upload finishes in that session', async (t) => {
  await using app = await served(t.signal);
  const chatId = randomUUID();

  let left: string[];
  let cut: Response;
  {
    await using _held = await heldWrites(app.pool, 'eve_mirror_sessions');
    const answer = upload(app.origin, chatId, { filename: 'pixel.png' });
    left = await waitFor(
      async () => {
        assert.equal(await lockWaiters(app.pool, 'eve-channel'), 1);
        return newSessions(app.pool);
      },
      { signal: t.signal },
    );
    const { rows } = await app.pool.query(
      `SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = 'eve-channel'
          AND wait_event_type = 'Lock'`,
    );
    assert.deepStrictEqual(rows, [{ terminated: true }]);
    cut = await answer;
  }

  await received(await upload(app.origin, chatId, { filename: 'pixel.png' }));

  const { sessionId } = await app.mirror.session({ chatId, userId: 'grace' });
  assert.deepStrictEqual(
    { cut: cut.status, left, started: await newSessions(app.pool, left) },
    { cut: 500, left: [sessionId], started: [] },
  );
});
