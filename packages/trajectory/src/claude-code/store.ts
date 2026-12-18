import { open, readFile, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import type { Diagnostic } from '../adapter.ts';
import type { ContentPart, ObservationResult, Trajectory } from '../atif.ts';
import { SessionReadError } from '../errors.ts';
import type { MemoryWrite, PersistedOutput } from '../facts.ts';
import { resultText, walkToolCalls } from '../steps.ts';
import type {
  Listing,
  MemoryWrites,
  PersistedOutputs,
  Store,
} from '../store.ts';
import { ClaudeCodeAdapter } from './adapter.ts';
import { ClaudeCodeMemoryFolder } from './memory.ts';
import { ClaudeCodeSession } from './session.ts';

/** The segments of one Claude Code session across /clear, and the ids it names whose transcript is gone. */
export interface ClaudeCodeChain {
  /** Oldest first. */
  readonly segments: readonly ClaudeCodeSegment[];
  /** Ids a `derived-from` entry names whose transcript is not in the store. */
  readonly missing: readonly string[];
}

/**
 * One segment of a /clear chain: the session and the run it belongs to, which
 * `read(session, { run })` writes as ATIF `session_id` and
 * `continued_trajectory_ref` (ADR 0007).
 */
export interface ClaudeCodeSegment {
  readonly session: ClaudeCodeSession;
  /** `id` is the chain's first session id; `continuedBy` the next segment's transcript, absent on the last. */
  readonly run: { readonly id: string; readonly continuedBy?: string };
}

/**
 * A listed session and what its transcript's head records, as the Claude
 * Agent SDK's `listSessions` gives `SDKSessionInfo`. `id` is the session id,
 * `changed` the newest mtime of the main transcript and its subagent
 * transcripts, and `headless` is `entrypoint: 'sdk-cli'` (ADR 0013).
 */
export interface ClaudeCodeSessionInfo extends Listing<ClaudeCodeSession> {
  /** The first `cwd` an entry in the transcript's first 64 KB records; undefined when none does or the transcript cannot be read. */
  readonly cwd: string | undefined;
  /** How the session ran: the first `entrypoint` in the same 64 KB, read as `cwd` is. `sdk-cli` is a headless run (`claude -p`, the Agent SDK). */
  readonly entrypoint: ClaudeCodeEntrypoint | undefined;
}

/** Claude Code's `entrypoint` (CLI 2.1.335). The CLI adds values over time, so any other string can appear. */
export type ClaudeCodeEntrypoint =
  | 'cli'
  | 'sdk-cli'
  | 'sdk-ts'
  | 'sdk-py'
  | 'claude-vscode'
  | 'claude-desktop'
  | (string & {});

/** How much of a transcript a listing reads: the Agent SDK's lite read takes the same 64 KB. */
const HEAD_BYTES = 64 * 1024;

/**
 * A Claude Code store: the folder that holds `projects/`. The root is
 * required, and nothing here reads the home folder, the environment or the
 * clock (ADR 0005). `sessions()`, `session()`, `memoryFolders()`, and
 * `chain()` when it looks a segment up by id, throw the file system's error
 * (ENOENT, ENOTDIR) when the root holds no `projects/` folder; an empty
 * `projects/` lists nothing.
 */
export class ClaudeCodeStore implements Store<ClaudeCodeSession> {
  readonly root: string;
  readonly adapter = new ClaudeCodeAdapter();

  constructor(options: { root: string }) {
    this.root = options.root;
  }

  /**
   * Each main transcript (`projects/<project>/<id>.jsonl`) changed at or after
   * `since`, newest first, with the first `cwd` and `entrypoint` of its first
   * 64 KB (ADR 0008's amendment). A session changed when its main transcript
   * or one of its subagent transcripts did. It never reads a whole transcript,
   * and subagent transcripts are not sessions.
   */
  async *sessions(options: {
    since: Date;
  }): AsyncIterable<ClaudeCodeSessionInfo> {
    const since = options.since.getTime();
    const found: { session: ClaudeCodeSession; changed: number }[] = [];
    for (const project of await this.#projects()) {
      for (const name of await listOrEmpty(project)) {
        if (!name.endsWith('.jsonl')) continue;
        const session = new ClaudeCodeSession(join(project, name));
        const subagents = session.subagentsPath;
        const subagentTimes = await Promise.all(
          (await listOrEmpty(subagents))
            .filter((file) => file.endsWith('.jsonl'))
            .map(async (file) => (await stat(join(subagents, file))).mtimeMs),
        );
        const changed = Math.max(
          (await stat(session.transcriptPath)).mtimeMs,
          ...subagentTimes,
        );
        if (changed >= since) found.push({ session, changed });
      }
    }
    for (const { session, changed } of found.toSorted(
      (a, b) => b.changed - a.changed,
    )) {
      const { cwd, entrypoint } = await head(session.transcriptPath);
      yield {
        session,
        id: session.sessionId,
        cwd,
        entrypoint,
        headless: entrypoint === 'sdk-cli',
        changed: new Date(changed),
      };
    }
  }

  /**
   * Each `Write` and `Edit` the trajectory made to its project's memory
   * folder (`projects/<project>/memory`, beside the transcript), from
   * `ClaudeCodeMemoryFolder.activity()`'s created, updated and edited events.
   * A folder that `autoMemoryDirectory` moves elsewhere is not followed.
   */
  async memoryWrites(
    listing: Listing<ClaudeCodeSession>,
    trajectory: Trajectory,
  ): Promise<MemoryWrites> {
    const folder = new ClaudeCodeMemoryFolder({
      path: listing.session.memoryPath,
    });
    const { events, diagnostics } = folder.activity(trajectory);
    const writes = events.flatMap((event): MemoryWrite[] =>
      event.kind === 'read' || event.kind === 'recalled'
        ? []
        : [
            {
              trajectoryId: event.trajectoryId,
              stepId: event.stepId,
              toolCallId: event.toolCallId,
              path: event.path,
              kind: event.kind,
              after: event.after,
              before: event.before,
            },
          ],
    );
    return { writes, diagnostics };
  }

  /**
   * The full text of each tool output the trajectory and its subagents saved
   * to `tool-results/`, from the file the result's `toolUseResult.persistedOutputPath`
   * names, or else its `<persisted-output>` preview header (WebFetch records
   * no path). The file is found by its name in the main session's own
   * `projects/<project>/<id>/tool-results/`, a subagent's too, never at the
   * recorded absolute path, which goes stale when a project folder moves. A
   * `.json` file holds content blocks, whose text parts are joined; any other
   * file is UTF-8 text. A file that is gone gives a `missing_persisted_output`
   * diagnostic; any other read error throws.
   */
  async persistedOutputs(
    listing: Listing<ClaudeCodeSession>,
    trajectory: Trajectory,
  ): Promise<PersistedOutputs> {
    const toolResults = listing.session.toolResultsPath;
    const outputs: PersistedOutput[] = [];
    const diagnostics: Diagnostic[] = [];
    for (const { trajectoryId, step, call, result } of walkToolCalls(
      trajectory,
    )) {
      if (result === undefined) continue;
      const pointer = persistedOutputPath(result);
      if (pointer === undefined) continue;
      const path = join(toolResults, basename(pointer));
      const text = await readPersistedOutput(path);
      if (text === undefined) {
        diagnostics.push({
          code: 'missing_persisted_output',
          path,
          message: `the saved output of tool call ${call.tool_call_id} is gone`,
        });
        continue;
      }
      outputs.push({
        trajectoryId,
        stepId: step.step_id,
        toolCallId: call.tool_call_id,
        text,
      });
    }
    return { outputs, diagnostics };
  }

  /** The session whose transcript a project holds, or undefined when none does. */
  async session(sessionId: string): Promise<ClaudeCodeSession | undefined> {
    if (!isSessionId(sessionId)) return undefined;
    for (const project of await this.#projects()) {
      const path = join(project, `${sessionId}.jsonl`);
      if (await isFile(path)) return new ClaudeCodeSession(path);
    }
    return undefined;
  }

  /**
   * The segments of the session's /clear chain, oldest first (ADR 0007, as
   * agent-plugin housekeeping's `apps/personal/skills/housekeeping/src/session.mjs` walks it). It follows every
   * `claude_code_session` a `derived-from` entry names, whatever its `via`,
   * skips ids already in the chain (a resume names its own session), and looks
   * beside the current transcript before every project. Each segment's run
   * has the chain's first id and the next segment's transcript; a reader
   * passes it to `read(session, { run })`.
   */
  async chain(session: ClaudeCodeSession): Promise<ClaudeCodeChain> {
    const seen = new Set<string>();
    const found: ClaudeCodeSession[] = [];
    const missing: string[] = [];
    const queue: { id: string; segment: ClaudeCodeSession | undefined }[] = [
      { id: session.sessionId, segment: session },
    ];
    for (let next = queue.shift(); next; next = queue.shift()) {
      if (seen.has(next.id)) continue;
      seen.add(next.id);
      if (!next.segment) {
        missing.push(next.id);
        continue;
      }
      found.push(next.segment);
      for (const id of await derivedFrom(next.segment.transcriptPath)) {
        if (seen.has(id)) continue;
        const beside = join(
          dirname(next.segment.transcriptPath),
          `${id}.jsonl`,
        );
        const segment =
          isSessionId(id) && (await isFile(beside))
            ? new ClaudeCodeSession(beside)
            : await this.session(id);
        queue.push({ id, segment });
      }
    }

    const oldestFirst = found.toReversed();
    const id = oldestFirst[0]?.sessionId ?? session.sessionId;
    return {
      segments: oldestFirst.map((segment, index) => {
        const continuedBy = oldestFirst[index + 1]?.transcriptPath;
        return {
          session: segment,
          run: continuedBy === undefined ? { id } : { id, continuedBy },
        };
      }),
      missing,
    };
  }

  /**
   * Each `projects/<project>/memory` folder, with its project folder name. A
   * project with no memory folder is skipped. A folder that
   * `autoMemoryDirectory` moves elsewhere opens with `new
   * ClaudeCodeMemoryFolder({ path })`.
   */
  async *memoryFolders(): AsyncIterable<{
    project: string;
    folder: ClaudeCodeMemoryFolder;
  }> {
    for (const project of await this.#projects()) {
      const path = join(project, 'memory');
      if (!(await isFolder(path))) continue;
      yield {
        project: basename(project),
        folder: new ClaudeCodeMemoryFolder({ path }),
      };
    }
  }

  /** The project folders; a root without `projects/` throws the file system's error, so a wrong root never lists as empty. */
  async #projects(): Promise<string[]> {
    const projects = join(this.root, 'projects');
    const names = await readdir(projects);
    return names.map((name) => join(projects, name));
  }
}

/** The session ids a transcript's `derived-from` entries name. */
async function derivedFrom(path: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (cause) {
    throw new SessionReadError(path, 'could not read the transcript', {
      cause,
    });
  }
  const ids: string[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"derived-from"')) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      !isRecord(entry) ||
      entry.type !== 'derived-from' ||
      !Array.isArray(entry.sessions)
    ) {
      continue;
    }
    for (const from of entry.sessions) {
      if (
        isRecord(from) &&
        from.type === 'claude_code_session' &&
        typeof from.id === 'string'
      ) {
        ids.push(from.id);
      }
    }
  }
  return ids;
}

/**
 * The first `cwd` and the first `entrypoint` that entries of the transcript's
 * first 64 KB record. A line the limit cuts is not read; a transcript the
 * process cannot open (gone since the listing saw it, or locked) records none.
 */
async function head(
  path: string,
): Promise<Pick<ClaudeCodeSessionInfo, 'cwd' | 'entrypoint'>> {
  await using file = await open(path).catch((error: unknown) => {
    const code = isRecord(error) ? error.code : undefined;
    if (code === 'ENOENT' || code === 'EACCES') return undefined;
    throw error;
  });
  if (file === undefined) return { cwd: undefined, entrypoint: undefined };
  let cwd: string | undefined;
  let entrypoint: string | undefined;
  const bytes = Buffer.alloc(HEAD_BYTES);
  const { bytesRead } = await file.read(bytes, 0, HEAD_BYTES, 0);
  for (const line of bytes.toString('utf8', 0, bytesRead).split('\n')) {
    if (cwd !== undefined && entrypoint !== undefined) break;
    if (!line.includes('"cwd"') && !line.includes('"entrypoint"')) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;
    if (typeof entry.cwd === 'string') cwd ??= entry.cwd;
    if (typeof entry.entrypoint === 'string') entrypoint ??= entry.entrypoint;
  }
  return { cwd, entrypoint };
}

/** parse-cc 0.2.0's header of a `<persisted-output>` preview; its second group is the saved file's path. */
const PERSISTED_OUTPUT_HEADER =
  /^<persisted-output>\nOutput too large \([^)]+\)\. Full output saved to: ([^\n]+)\n/;

/** The path a result records for its saved output, or undefined when the output is in the transcript whole. */
function persistedOutputPath(result: ObservationResult): string | undefined {
  const claudeCode = result.extra?.claude_code;
  const toolUseResult = isRecord(claudeCode)
    ? claudeCode.tool_use_result
    : undefined;
  if (
    isRecord(toolUseResult) &&
    typeof toolUseResult.persistedOutputPath === 'string'
  ) {
    return toolUseResult.persistedOutputPath;
  }
  return PERSISTED_OUTPUT_HEADER.exec(resultText(result.content))?.[1];
}

/** A saved output's text, or undefined when its file is gone. */
async function readPersistedOutput(path: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (!path.endsWith('.json')) return text;
  const blocks: unknown = JSON.parse(text);
  if (!Array.isArray(blocks)) return text;
  return resultText(
    blocks.flatMap((block): ContentPart[] =>
      isRecord(block) && block.type === 'text' && typeof block.text === 'string'
        ? [{ type: 'text', text: block.text }]
        : [],
    ),
  );
}

/** A folder's entries, or none when the folder does not exist or is not a folder. */
async function listOrEmpty(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch (error) {
    const code = isRecord(error) ? error.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw error;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

async function isFolder(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

/** A session id names a file in a project folder, never a path out of it. */
function isSessionId(id: string): boolean {
  return id !== '' && id !== '.' && id !== '..' && !/[/\\]/.test(id);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
