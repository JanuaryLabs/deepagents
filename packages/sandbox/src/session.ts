import {
  type Experimental_SandboxProcess,
  createTextOutputCapture,
  extractLines,
} from '@ai-sdk/provider-utils';
import { hash } from 'node:crypto';
import { posix } from 'node:path';
import { text } from 'node:stream/consumers';

import type {
  ChatSandbox,
  CommandResult,
  DisposableSandbox,
  SandboxContext,
  SandboxFiles,
  SandboxReadinessOptions,
  SandboxSession,
} from './types.ts';

// The parts every process-backed session builds the same way: the container,
// Microsandbox and Daytona sessions. How each backend kills, stats, lists and
// deletes stays with the backend.

/**
 * The `commandTimeout` when one is set: any number but 0 and NaN, so a negative
 * one counts too.
 */
export function commandTimeoutIfSet(
  commandTimeout: number | undefined,
): number | undefined {
  return commandTimeout === 0 || Number.isNaN(commandTimeout)
    ? undefined
    : commandTimeout;
}

/**
 * The native name and labels of a chat's sandbox. Running deployments find
 * their sandboxes by them, so neither may change.
 */
export class ChatIdentity {
  readonly #namespace: string;
  readonly #chatId: string;

  constructor(namespace: string, chat: SandboxContext) {
    this.#namespace = namespace;
    this.#chatId = chat.chatId;
  }

  /** One per namespace and chat, valid on every backend. */
  get name(): string {
    return `sandbox-${hash('sha256', JSON.stringify([this.#namespace, this.#chatId])).slice(0, 32)}`;
  }

  /** What an operator or a test finds the sandbox by. */
  get labels(): Record<string, string> {
    return {
      'deepagents.sandbox.namespace': this.#namespace,
      'deepagents.sandbox.chat': this.#chatId,
    };
  }
}

/** How {@link guardSession} guards the operations of a session. */
export interface SessionGuard {
  /** What `release` runs, once. */
  release: () => Promise<void>;
  /** The message of the Error every operation rejects with once `release` was called. */
  releasedMessage: string;
  /** How an operation finds out that the sandbox is no longer the one the session reached. */
  assertCurrent: Presence;
}

/**
 * A check to run before each operation, which rejects with
 * `SandboxNotFoundError` when the sandbox is gone or replaced, or the word of
 * a backend whose own calls already reject so.
 */
export type Presence = 'each call rejects' | (() => void | Promise<void>);

/**
 * Guards every operation of `session`: once `release` was called, each
 * rejects with an Error of `releasedMessage`; until then each runs
 * `assertCurrent` first. `release` runs the guard's `release` once however
 * often it is called, and `assertOpen` throws as a released operation does.
 */
function guardSession(
  session: SandboxSession,
  sessionGuard: SessionGuard,
): {
  session: SandboxSession;
  release: () => Promise<void>;
  assertOpen: () => void;
} {
  const { live, release, assertOpen } = guard(sessionGuard);
  return {
    session: Object.assign(session, {
      run: live(session, session.run),
      spawn: live(session, session.spawn),
      readFile: live(session, session.readFile),
      readBinaryFile: live(session, session.readBinaryFile),
      readTextFile: live(session, session.readTextFile),
      writeFile: live(session, session.writeFile),
      writeBinaryFile: live(session, session.writeBinaryFile),
      writeTextFile: live(session, session.writeTextFile),
      stat: live(session, session.stat),
      listDirectory: live(session, session.listDirectory),
      deleteFile: live(session, session.deleteFile),
    }),
    release,
    assertOpen,
  };
}

/**
 * `files` as a {@link SandboxFiles}, guarded as {@link guardSession} guards a
 * session; disposing it runs `release` once.
 */
export function guardFiles(
  files: Pick<SandboxSession, 'readBinaryFile' | 'writeBinaryFile' | 'stat'>,
  filesGuard: SessionGuard,
): SandboxFiles {
  const { live, release } = guard(filesGuard);
  return {
    readBinaryFile: live(files, files.readBinaryFile),
    writeBinaryFile: live(files, files.writeBinaryFile),
    stat: live(files, files.stat),
    [Symbol.asyncDispose]: release,
  };
}

/** What `guardSession` and `guardFiles` wrap each operation in. */
function guard({ release, releasedMessage, assertCurrent }: SessionGuard) {
  let releasing: Promise<void> | undefined;
  const releaseOnce = () => (releasing ??= release());
  const assertOpen = () => {
    if (releasing !== undefined) throw new Error(releasedMessage);
  };
  const live =
    <Args extends unknown[], Result>(
      target: object,
      operation: (...args: Args) => PromiseLike<Result>,
    ) =>
    async (...args: Args): Promise<Result> => {
      assertOpen();
      await (assertCurrent === 'each call rejects'
        ? undefined
        : assertCurrent());
      return operation.apply(target, args);
    };
  return { live, release: releaseOnce, assertOpen };
}

/** What a backend gives {@link chatSandboxHandle} beside the session. */
export interface ChatSandboxLifecycle extends Omit<
  SessionGuard,
  'releasedMessage'
> {
  /** The backend's `resume`, which makes its own check that the sandbox is the handle's. */
  resume: () => Promise<void>;
  /** The handle's {@link ChatSandbox.defaultWorkingDirectory}. */
  defaultWorkingDirectory: string;
  /** The caller's hook, which gates the handle: one that fails it is closed. */
  readiness: SandboxReadinessOptions['readiness'];
}

/**
 * Makes `session` the handle of chat `chatId`, once `readiness` passed on it.
 * `close`, which a failed readiness also calls, runs `release` once;
 * afterwards every operation, `resume` too, rejects with an Error that names
 * the chat.
 */
export async function chatSandboxHandle(
  chatId: string,
  session: SandboxSession,
  {
    resume,
    release,
    assertCurrent,
    defaultWorkingDirectory,
    readiness,
  }: ChatSandboxLifecycle,
): Promise<ChatSandbox> {
  const guarded = guardSession(session, {
    release,
    releasedMessage: `The sandbox handle of chat "${chatId}" is closed.`,
    assertCurrent,
  });
  const handle = Object.assign(guarded.session, {
    defaultWorkingDirectory,
    resume: async () => {
      guarded.assertOpen();
      return resume();
    },
    close: guarded.release,
    [Symbol.asyncDispose]: guarded.release,
  });
  return ready(handle, readiness, guarded.release);
}

/** `sandbox` once `readiness` passed on it; a failed one runs `release`. */
export async function ready<T extends SandboxSession>(
  sandbox: T,
  readiness: SandboxReadinessOptions['readiness'],
  release: () => Promise<void>,
): Promise<T> {
  await using onFailure = new AsyncDisposableStack();
  onFailure.defer(release);
  await readiness?.(sandbox);
  onFailure.move();
  return sandbox;
}

/**
 * Makes `session` a one-off sandbox, once `readiness` passed on it. `dispose`,
 * which a failed readiness also calls, runs the guard's `release` once.
 */
export async function disposableSandbox(
  session: SandboxSession,
  {
    readiness,
    ...sessionGuard
  }: SessionGuard & Pick<ChatSandboxLifecycle, 'readiness'>,
): Promise<DisposableSandbox> {
  const { session: guarded, release } = guardSession(session, sessionGuard);
  return ready(
    Object.assign(guarded, {
      dispose: release,
      [Symbol.asyncDispose]: release,
    }),
    readiness,
    release,
  );
}

/** The contract types `encoding` as a string; Node accepts only its own names. */
function bufferEncoding(encoding = 'utf-8'): BufferEncoding {
  if (!Buffer.isEncoding(encoding)) {
    throw new TypeError(`Unknown encoding: ${encoding}`);
  }
  return encoding;
}

/**
 * `path` against `directory` when it is relative. Joined, not normalized, so
 * that `link/..` follows the link, as it does in a command.
 */
export function resolveIn(directory: string, path: string): string {
  return posix.isAbsolute(path) ? path : `${directory}/${path}`;
}

/** The text calls of a session, over its binary calls. */
export function textCalls({
  readBinaryFile,
  writeBinaryFile,
}: Pick<DisposableSandbox, 'readBinaryFile' | 'writeBinaryFile'>): Pick<
  DisposableSandbox,
  'readTextFile' | 'writeTextFile'
> {
  return {
    readTextFile: async ({ startLine, endLine, encoding, ...options }) => {
      const bytes = await readBinaryFile(options);
      if (!bytes) return null;
      return extractLines({
        text: Buffer.from(bytes).toString(bufferEncoding(encoding)),
        startLine,
        endLine,
      });
    },
    writeTextFile: ({ content, encoding, ...options }) =>
      writeBinaryFile({
        ...options,
        content: Buffer.from(content, bufferEncoding(encoding)),
      }),
  };
}

/**
 * The stream calls of a session that moves whole files, over its binary
 * calls: each holds the file in memory.
 */
export function streamCalls({
  readBinaryFile,
  writeBinaryFile,
}: Pick<DisposableSandbox, 'readBinaryFile' | 'writeBinaryFile'>): Pick<
  DisposableSandbox,
  'readFile' | 'writeFile'
> {
  return {
    readFile: async (options) => {
      const bytes = await readBinaryFile(options);
      return bytes && ReadableStream.from([bytes]);
    },
    writeFile: async ({ content, ...options }) =>
      writeBinaryFile({
        ...options,
        content: await new Response(content).bytes(),
      }),
  };
}

/** Killing a process on abort failed; the process runs on until it exits. */
class AbortKillWarning extends Error {
  readonly code = 'DEEPAGENTS_CONTEXT_ABORT_KILL_FAILED';
  readonly detail: string;

  constructor(failure: unknown, reason: unknown) {
    super(
      `Killing a process on abort failed, and the process runs on until it exits: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.name = 'AbortKillWarning';
    this.detail = `abort reason: ${Error.isError(reason) ? reason.message : String(reason)}`;
  }
}

/**
 * The control of a spawned process: a kill that runs once however often it is
 * called, a kill when `abortSignal` aborts (at once when it already has), and
 * a `wait` that rejects with the abort reason once the process is gone.
 */
export function controlProcess({
  exitCode,
  kill: stop,
  abortSignal,
}: {
  exitCode: Promise<number>;
  kill: () => Promise<void>;
  abortSignal: AbortSignal | undefined;
}): {
  wait: Experimental_SandboxProcess['wait'];
  kill: () => Promise<void>;
} {
  let killing: Promise<void> | undefined;
  const kill = () => (killing ??= stop());
  const onAbort = () => {
    void kill().catch((error: unknown) => {
      process.emitWarning(new AbortKillWarning(error, abortSignal?.reason));
    });
  };
  if (abortSignal?.aborted) onAbort();
  else abortSignal?.addEventListener('abort', onAbort, { once: true });
  void exitCode
    .catch(() => {})
    .finally(() => abortSignal?.removeEventListener('abort', onAbort));
  return {
    wait: async () => ({
      exitCode: await exitCode.finally(() => abortSignal?.throwIfAborted()),
    }),
    kill,
  };
}

/**
 * Reads a spawned process to its end, as `run` returns it. With
 * `maxOutputLength` it keeps only that prefix of each stream and reports the
 * full lengths: the AI SDK sandbox contract's bounded output.
 */
export async function collect(
  process: Experimental_SandboxProcess,
  maxOutputLength: number | undefined,
): Promise<CommandResult> {
  if (maxOutputLength === undefined) {
    const [stdout, stderr, { exitCode }] = await Promise.all([
      text(process.stdout),
      text(process.stderr),
      process.wait(),
    ]);
    return { stdout, stderr, exitCode };
  }
  const [stdout, stderr, { exitCode }] = await Promise.all([
    capture(process.stdout, maxOutputLength),
    capture(process.stderr, maxOutputLength),
    process.wait(),
  ]);
  return {
    stdout: stdout.text,
    stdoutLength: stdout.length,
    stderr: stderr.text,
    stderrLength: stderr.length,
    exitCode,
  };
}

async function capture(
  stream: ReadableStream<Uint8Array>,
  maxLength: number,
): Promise<ReturnType<typeof createTextOutputCapture>> {
  const output = createTextOutputCapture({ maxLength });
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    output.append(decoder.decode(chunk, { stream: true }));
  }
  output.append(decoder.decode());
  return output;
}

interface ByteReadable {
  stream: ReadableStream<Uint8Array>;
  enqueue(chunk: Uint8Array): void;
  close(): void;
  error(reason: unknown): void;
}

/**
 * A byte stream fed from one interleaved process output. One source feeds two
 * of these, so honoring each stream's backpressure would deadlock (waiting on
 * stdout's `pull` while the next chunk is stderr stalls both): chunks queue
 * until read. After its reader cancels, chunks for it are dropped and the
 * process keeps running, as the AI SDK's own sandbox adapter does.
 */
export function createByteReadable(): ByteReadable {
  const ended: Omit<ByteReadable, 'stream'> = {
    enqueue() {},
    close() {},
    error() {},
  };
  let sink = ended;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      sink = {
        enqueue(chunk) {
          if (chunk.length > 0) controller.enqueue(chunk);
        },
        close() {
          sink = ended;
          controller.close();
        },
        error(reason) {
          sink = ended;
          controller.error(reason);
        },
      };
    },
    cancel() {
      sink = ended;
    },
  });

  return {
    stream,
    enqueue: (chunk) => sink.enqueue(chunk),
    close: () => sink.close(),
    error: (reason) => sink.error(reason),
  };
}
