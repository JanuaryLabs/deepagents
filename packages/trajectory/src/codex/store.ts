import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { createZstdDecompress } from 'node:zlib';

import type { Listing, Store } from '../store.ts';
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
  cwd: string | undefined;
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
   * the root thread's id, `cwd` its `session_meta` cwd, `headless` its
   * `source: 'exec'`, and `changed` the newest mtime among the rollouts of
   * the thread and every thread under it, the time `since` compares.
   */
  async *sessions(options: {
    since: Date;
  }): AsyncIterable<Listing<CodexThread>> {
    for await (const { thread, root, changed } of this.#roots(options.since)) {
      yield {
        session: thread,
        id: thread.threadId,
        cwd: root.cwd,
        headless: root.source === 'exec',
        changed: new Date(changed),
      };
    }
  }

  /** Always no writes and no diagnostics: Codex has no memory folder that a session writes; it builds its memory bank itself (`memories()`, ADR 0011). */
  readonly memoryWrites: Store<CodexThread>['memoryWrites'] = () =>
    Promise.resolve({ writes: [], diagnostics: [] });

  /** Always no outputs and no diagnostics: Codex cuts a long tool output inside the rollout and saves no copy elsewhere. */
  readonly persistedOutputs: Store<CodexThread>['persistedOutputs'] = () =>
    Promise.resolve({ outputs: [], diagnostics: [] });

  async *#roots(
    sinceDate: Date,
  ): AsyncIterable<{ thread: CodexThread; root: Thread; changed: number }> {
    const since = sinceDate.getTime();
    const threads = new Map<string, Thread>();
    for (const path of await this.#rolloutFiles()) {
      const changed = (await stat(path)).mtimeMs;
      if (changed >= since) await add(threads, path, changed);
    }

    const groups = new Map<string, Thread[]>();
    for (const thread of threads.values()) {
      const rootId = rootOf(thread.threadId, threads);
      groups.set(rootId, [...(groups.get(rootId) ?? []), thread]);
    }
    const roots = [...groups].map(([rootId, members]) => ({
      rootId,
      members,
      changed: Math.max(
        ...members.flatMap((member) => member.rollouts.map((r) => r.changed)),
      ),
    }));
    for (const { rootId, members, changed } of roots.toSorted(
      (a, b) => b.changed - a.changed,
    )) {
      const root = members.find((member) => member.threadId === rootId);
      if (root) yield { thread: codexThread(root, members), root, changed };
    }
  }

  /**
   * One thread by id, with every thread under it, or undefined when no
   * rollout file names it. Its rollouts are the files whose name carries the
   * id. A thread under it is created while its parent runs, and Codex thread
   * ids are UUIDv7, so it reads the `session_meta` only of the rollouts whose
   * id time lies between the thread's id time and the last change of the
   * threads found so far, not of every rollout.
   */
  async thread(threadId: string): Promise<CodexThread | undefined> {
    const files = (await this.#rolloutFiles()).map((path) => ({
      path,
      threadId: namedThreadId(path),
    }));
    const threads = new Map<string, Thread>();
    for (const file of files.filter((file) => file.threadId === threadId)) {
      await add(threads, file.path, (await stat(file.path)).mtimeMs);
    }
    const root = threads.get(threadId);
    if (!root) return undefined;

    const from = idTime(threadId);
    const unread =
      from === undefined
        ? []
        : files.flatMap((file) => {
            const time = idTime(file.threadId);
            return file.threadId !== threadId &&
              time !== undefined &&
              time >= from
              ? [{ path: file.path, time }]
              : [];
          });
    const members = () =>
      [...threads.values()].filter((thread) =>
        descends(thread.threadId, threadId, threads),
      );
    let until = lastChange([root]);
    for (;;) {
      const due = unread.filter((file) => file.time <= until);
      for (const file of due) {
        unread.splice(unread.indexOf(file), 1);
        await add(threads, file.path, (await stat(file.path)).mtimeMs);
      }
      const next = lastChange(members());
      if (next <= until) break;
      until = next;
    }
    return codexThread(root, members());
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

/** Adds one rollout to its thread, from its name and its `session_meta`. */
async function add(
  threads: Map<string, Thread>,
  path: string,
  changed: number,
): Promise<void> {
  const named = parseRolloutFileName(basename(path));
  const meta = parseSessionMetaLine(await firstLine(path));
  const threadId = meta?.threadId ?? named?.threadId ?? basename(path);
  const thread = threads.get(threadId) ?? {
    threadId,
    parentId: null,
    rollouts: [],
    source: undefined,
    originator: undefined,
    cwd: undefined,
  };
  thread.source ??= meta?.source;
  thread.originator ??= meta?.originator;
  thread.cwd ??= meta?.cwd;
  thread.rollouts.push({
    path,
    rolloutId: named?.rolloutId ?? threadId,
    timestamp: named?.timestamp ?? '',
    changed,
  });
  thread.parentId ??=
    meta?.sessionId && meta.sessionId !== threadId
      ? meta.sessionId
      : (meta?.parentThreadId ?? null);
  threads.set(threadId, thread);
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

/** Whether `threadId` is `ancestorId` or under it, following parents among the threads read. */
function descends(
  threadId: string,
  ancestorId: string,
  threads: Map<string, Thread>,
): boolean {
  const seen = new Set<string>();
  let current: string | null | undefined = threadId;
  while (current && !seen.has(current)) {
    if (current === ancestorId) return true;
    seen.add(current);
    current = threads.get(current)?.parentId;
  }
  return false;
}

function lastChange(threads: Thread[]): number {
  return Math.max(
    ...threads.flatMap((thread) => thread.rollouts.map((r) => r.changed)),
  );
}

/** The thread id a rollout's file name carries; undefined when the name is not a rollout's. */
function namedThreadId(path: string): string | undefined {
  return parseRolloutFileName(basename(path))?.threadId;
}

/** The Unix milliseconds a UUIDv7 carries in its first 48 bits; undefined for another id. */
function idTime(id: string | undefined): number | undefined {
  if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-7/i.test(id)) return undefined;
  return Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16);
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

/** Follows parents while they're among the files, so an orphan is its own root. */
function rootOf(threadId: string, threads: Map<string, Thread>): string {
  const seen = new Set([threadId]);
  let current = threadId;
  for (;;) {
    const parentId = threads.get(current)?.parentId;
    if (!parentId || !threads.has(parentId) || seen.has(parentId))
      return current;
    seen.add(parentId);
    current = parentId;
  }
}

/** The rollout files among a folder's recursive entries, a `.jsonl.zst` dropped when its `.jsonl` is there. */
function rolloutFiles(folder: string, names: string[]): string[] {
  const rollouts = new Set(
    names.filter((name) => /^rollout-.+\.jsonl(\.zst)?$/.test(basename(name))),
  );
  return [...rollouts]
    .filter(
      (name) => !(name.endsWith('.zst') && rollouts.has(name.slice(0, -4))),
    )
    .map((name) => join(folder, name));
}

/** The first line of a rollout, decompressing a `.zst` only as far as that line; null when it cannot be read. */
async function firstLine(path: string): Promise<string | null> {
  const file = createReadStream(path);
  const input = path.endsWith('.zst')
    ? file.pipe(createZstdDecompress())
    : file;
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) return line;
    return null;
  } catch {
    return null;
  } finally {
    lines.close();
    file.destroy();
    input.destroy();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
