import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream';
import { createZstdDecompress } from 'node:zlib';

import type { Listing, SessionInfo, Store } from '../store.ts';
import { CodexAdapter } from './adapter.ts';
import { CodexMemoryBank, type CodexMemoryVersion } from './memory.ts';
import {
  CODEX_ROLLOUT_DIRS,
  parseRolloutFileName,
  parseSessionMetaLine,
} from './session-meta.ts';
import { CodexThread } from './thread.ts';

interface Rollout {
  path: string;
  rolloutId: string;
  timestamp: string;
  changed: number;
}

interface Thread {
  threadId: string;
  parentId: string | null;
  rollouts: Rollout[];
  source: string | undefined;
  originator: string | undefined;
  /** Undefined when no rollout of the thread had both a rollout file name and a `session_meta` timestamp. */
  clock: RolloutClock | undefined;
}

/**
 * The clock a thread's writer named its rollouts by. Codex names a rollout
 * by the local time it started it and writes the same instant in UTC as the
 * `session_meta` timestamp, so the two give the writer's UTC offset, and
 * with it the instant of any rollout the same writer named.
 */
class RolloutClock {
  /** When the thread started, in UTC milliseconds, to the second as its name has it. */
  readonly started: number;
  readonly #offset: number;

  /** `named` is the rollout file name's time, `started` the `session_meta` timestamp in UTC milliseconds. */
  constructor(named: string, started: number) {
    this.started = started - (started % 1000);
    this.#offset = wallTime(named) - this.started;
  }

  /** The UTC milliseconds of a rollout file name's time. */
  instant(named: string): number {
    return wallTime(named) - this.#offset;
  }
}

/** A rollout file name's `YYYY-MM-DDTHH-MM-SS` as if it were UTC. */
function wallTime(named: string): number {
  const [date, time] = named.split('T');
  return Date.parse(`${date}T${time.replaceAll('-', ':')}Z`);
}

/**
 * A Codex store: the folder that holds `sessions/` and `archived_sessions/`.
 * The root is required, and nothing here reads the home folder, the
 * environment or the clock (ADR 0005). `threads()`, `sessions()` and
 * `thread()` throw the file system's error (ENOENT, ENOTDIR) when the root
 * holds no `sessions/` folder; an empty `sessions/` lists nothing, and
 * `archived_sessions/` may be absent.
 */
export class CodexStore implements Store<CodexThread> {
  readonly root: string;
  readonly adapter = new CodexAdapter();

  constructor(options: { root: string }) {
    this.root = options.root;
  }

  /**
   * Each root thread with a rollout changed at or after `since`, newest first.
   * A rollout is `.jsonl` or `.jsonl.zst`. It reads each rollout's first line
   * (`session_meta`) to group a subagent thread under its parent: the
   * parent is the meta's `session_id` when it differs
   * from the thread id, else its `parent_thread_id`, followed while the parent
   * is among the files, so an orphan is its own root.
   */
  async *threads(options: { since: Date }): AsyncIterable<CodexThread> {
    for await (const { thread } of this.#roots(options.since)) yield thread;
  }

  /**
   * The threads `threads()` lists, as the common listing (ADR 0013): `id` is
   * the root thread's id and `changed` the newest mtime among the rollouts of
   * the thread and every thread under it, the time `since` compares. It reads
   * each rollout's first line, as `threads()` does, to group the threads.
   */
  async *sessions(options: {
    since: Date;
  }): AsyncIterable<Listing<CodexThread>> {
    for await (const { thread, changed } of this.#roots(options.since)) {
      yield {
        session: thread,
        id: thread.threadId,
        changed: new Date(changed),
      };
    }
  }

  /**
   * The `cwd` of the root thread's `session_meta`, the first line of its
   * original rollout, and `headless` for its `source: 'exec'` (`codex exec`,
   * the SDKs); a meta with no source gives no `headless`, a first line that
   * is no `session_meta` gives neither. A rollout that is gone or cannot be
   * read throws the file system's error (ENOENT, EACCES).
   */
  async sessionInfo(listing: Listing<CodexThread>): Promise<SessionInfo> {
    const original = listing.session.rolloutPaths.at(0);
    const meta =
      original === undefined
        ? undefined
        : parseSessionMetaLine(await firstLine(original));
    return {
      ...(meta?.cwd === undefined ? {} : { cwd: meta.cwd }),
      ...(meta?.source === undefined
        ? {}
        : { headless: meta.source === 'exec' }),
    };
  }

  /** Always no writes and no diagnostics: Codex has no memory folder that a session writes; it builds its memory bank itself (`memories()`, ADR 0011). */
  readonly memoryWrites: Store<CodexThread>['memoryWrites'] = () =>
    Promise.resolve({ writes: [], diagnostics: [] });

  /** Always no outputs and no diagnostics: Codex cuts a long tool output inside the rollout and saves no copy elsewhere. */
  readonly persistedOutputs: Store<CodexThread>['persistedOutputs'] = () =>
    Promise.resolve({ outputs: [], diagnostics: [] });

  async *#roots(
    sinceDate: Date,
  ): AsyncIterable<{ thread: CodexThread; changed: number }> {
    const since = sinceDate.getTime();
    const forest = new ThreadForest();
    for (const path of await this.#rolloutFiles()) {
      const changed = (await stat(path)).mtimeMs;
      if (changed >= since) await forest.add(path, changed);
    }
    for (const { root, members, changed } of forest
      .trees()
      .toSorted((a, b) => b.changed - a.changed)) {
      yield { thread: codexThread(root, members), changed };
    }
  }

  /**
   * One thread by id, with every thread under it, or undefined when no
   * rollout file names it. Its rollouts are the files whose name carries the
   * id. A thread under it is created while its parent runs, and a rollout's
   * file name carries the local time it started, so it reads the
   * `session_meta` only of the rollouts whose name time lies between the
   * thread's start and the last change of the threads found so far, not of
   * every rollout. The thread's `session_meta` timestamp, the same start in
   * UTC, gives the writer's offset; a thread without one finds no thread
   * under it.
   */
  async thread(threadId: string): Promise<CodexThread | undefined> {
    const files = (await this.#rolloutFiles()).map((path) => ({
      path,
      name: parseRolloutFileName(basename(path)),
    }));
    const forest = new ThreadForest();
    for (const file of files.filter(
      (file) => file.name?.threadId === threadId,
    )) {
      await forest.add(file.path, (await stat(file.path)).mtimeMs);
    }
    const root = forest.get(threadId);
    if (!root) return undefined;

    const { clock } = root;
    const unread =
      clock === undefined
        ? []
        : files.flatMap(({ path, name }) => {
            if (!name || name.threadId === threadId) return [];
            const time = clock.instant(name.timestamp);
            return time >= clock.started ? [{ path, time }] : [];
          });
    let until = forest.lastChange(threadId);
    for (;;) {
      const due = unread.filter((file) => file.time <= until);
      for (const file of due) {
        unread.splice(unread.indexOf(file), 1);
        await forest.add(file.path, (await stat(file.path)).mtimeMs);
      }
      const next = forest.lastChange(threadId);
      if (next <= until) break;
      until = next;
    }
    return codexThread(root, forest.tree(threadId));
  }

  /**
   * One memory version at its default place under the root:
   * `memories_1.sqlite` and `memories/` (v1), `memories_v2_1.sqlite` and
   * `memories_v2/` (v2).
   */
  memories(version: CodexMemoryVersion): CodexMemoryBank {
    const name = version === 'v1' ? 'memories' : 'memories_v2';
    return new CodexMemoryBank({
      version,
      database: join(this.root, `${name}_1.sqlite`),
      folder: join(this.root, name),
    });
  }

  /**
   * Every rollout file in `sessions/` and `archived_sessions/`. A root without
   * `sessions/` throws the file system's error; `archived_sessions/` may be
   * absent, since Codex creates it only when it archives a thread.
   */
  async #rolloutFiles(): Promise<string[]> {
    const [sessionsFolder, archivedFolder] = CODEX_ROLLOUT_DIRS;
    const sessions = join(this.root, sessionsFolder);
    const archived = join(this.root, archivedFolder);
    const sessionNames = await readdir(sessions, { recursive: true });
    const archivedNames = await readdir(archived, { recursive: true }).catch(
      (error: unknown) => {
        if (isRecord(error) && error.code === 'ENOENT') return [];
        throw error;
      },
    );
    return [
      ...rolloutFiles(sessions, sessionNames),
      ...rolloutFiles(archived, archivedNames),
    ];
  }
}

/**
 * The threads read so far, by id, each under its parent while the parent is
 * among them, so an orphan is its own root.
 */
class ThreadForest {
  readonly #threads = new Map<string, Thread>();

  /** Adds one rollout to its thread, from its name and its `session_meta`. */
  async add(path: string, changed: number): Promise<void> {
    const named = parseRolloutFileName(basename(path));
    const meta = parseSessionMetaLine(await listedFirstLine(path));
    const threadId = meta?.threadId ?? named?.threadId ?? basename(path);
    const thread = this.#threads.get(threadId) ?? {
      threadId,
      parentId: null,
      rollouts: [],
      source: undefined,
      originator: undefined,
      clock: undefined,
    };
    thread.source ??= meta?.source;
    thread.originator ??= meta?.originator;
    thread.rollouts.push({
      path,
      rolloutId: named?.rolloutId ?? threadId,
      timestamp: named?.timestamp ?? '',
      changed,
    });
    thread.parentId ??=
      meta?.sessionId !== undefined &&
      meta.sessionId !== '' &&
      meta.sessionId !== threadId
        ? meta.sessionId
        : (meta?.parentThreadId ?? null);
    const started = Date.parse(meta?.timestamp ?? '');
    if (named && !Number.isNaN(started)) {
      thread.clock ??= new RolloutClock(named.timestamp, started);
    }
    this.#threads.set(threadId, thread);
  }

  get(threadId: string): Thread | undefined {
    return this.#threads.get(threadId);
  }

  /** The thread and every thread under it. */
  tree(threadId: string): Thread[] {
    return [...this.#threads.values()].filter((thread) =>
      this.#descends(thread.threadId, threadId),
    );
  }

  /** The newest change among the rollouts of the thread and every thread under it. */
  lastChange(threadId: string): number {
    return newest(this.tree(threadId));
  }

  /** Each root with the threads whose root it is, itself included, and their newest change. */
  trees(): { root: Thread; members: Thread[]; changed: number }[] {
    const groups = Map.groupBy(this.#threads.values(), (thread) =>
      this.#root(thread.threadId),
    );
    return [...groups].flatMap(([rootId, members]) => {
      const root = members.find((member) => member.threadId === rootId);
      return root ? [{ root, members, changed: newest(members) }] : [];
    });
  }

  /** Follows parents while they're among the threads, so an orphan is its own root. */
  #root(threadId: string): string {
    const seen = new Set([threadId]);
    let current = threadId;
    for (;;) {
      const parentId = this.#threads.get(current)?.parentId;
      if (
        parentId === undefined ||
        parentId === null ||
        parentId === '' ||
        !this.#threads.has(parentId) ||
        seen.has(parentId)
      )
        return current;
      seen.add(parentId);
      current = parentId;
    }
  }

  /** Whether `threadId` is `ancestorId` or under it, following parents among the threads. */
  #descends(threadId: string, ancestorId: string): boolean {
    const seen = new Set<string>();
    let current: string | null | undefined = threadId;
    while (
      current !== undefined &&
      current !== null &&
      current !== '' &&
      !seen.has(current)
    ) {
      if (current === ancestorId) return true;
      seen.add(current);
      current = this.#threads.get(current)?.parentId;
    }
    return false;
  }
}

function newest(threads: Thread[]): number {
  return Math.max(
    ...threads.flatMap((thread) => thread.rollouts.map((r) => r.changed)),
  );
}

function codexThread(root: Thread, members: Thread[]): CodexThread {
  return new CodexThread(
    root.threadId,
    ordered(root),
    members
      .filter((member) => member !== root)
      .toSorted((a, b) => a.threadId.localeCompare(b.threadId))
      .map((member) => ({
        threadId: member.threadId,
        rolloutPaths: ordered(member),
      })),
    { source: root.source, originator: root.originator },
  );
}

/** A thread's original rollout precedes those a revert wrote, each in name-time order. */
function ordered(thread: Thread): string[] {
  return thread.rollouts
    .toSorted(
      (a, b) =>
        a.timestamp.localeCompare(b.timestamp) ||
        Number(a.rolloutId !== thread.threadId) -
          Number(b.rolloutId !== thread.threadId) ||
        a.rolloutId.localeCompare(b.rolloutId),
    )
    .map((rollout) => rollout.path);
}

/** The rollout files among a folder's recursive entries, a `.jsonl.zst` dropped when its `.jsonl` is there. */
function rolloutFiles(folder: string, names: string[]): string[] {
  const rollouts = new Set(
    names.filter((name) =>
      /^rollout-.+\.jsonl(?:\.zst)?$/.test(basename(name)),
    ),
  );
  return [...rollouts]
    .filter(
      (name) => !(name.endsWith('.zst') && rollouts.has(name.slice(0, -4))),
    )
    .map((name) => join(folder, name));
}

/**
 * The first line of a rollout, decompressing a `.zst` only as far as that
 * line; null when the rollout is empty. A rollout that cannot be opened or
 * decompressed throws.
 */
async function firstLine(path: string): Promise<string | null> {
  const file = createReadStream(path);
  // pipeline() hands an open or decode error to the decompressor, which the
  // lines below read, and its callback takes the premature close of the stop.
  const input = path.endsWith('.zst')
    ? pipeline(file, createZstdDecompress(), () => {})
    : file;
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) return line;
    return null;
  } finally {
    lines.close();
    input.destroy();
  }
}

/**
 * A rollout's first line as the listing reads it: null when the rollout is
 * gone since its folder was read, locked, or a `.zst` that does not decode,
 * so the listing still names its thread by its file name; any other error
 * throws.
 */
async function listedFirstLine(path: string): Promise<string | null> {
  try {
    return await firstLine(path);
  } catch (error) {
    const code = isRecord(error) ? error.code : undefined;
    if (
      code === 'ENOENT' ||
      code === 'EACCES' ||
      code === 'Z_BUF_ERROR' ||
      (typeof code === 'string' && code.startsWith('ZSTD_error_'))
    ) {
      return null;
    }
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
