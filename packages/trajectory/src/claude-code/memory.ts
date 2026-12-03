import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import YAML from 'yaml';

import type { Diagnostic } from '../adapter.ts';
import type { AgentStep, Step, Trajectory } from '../atif.ts';

/** The kinds of memory Claude Code's memory guidelines name. */
export type ClaudeCodeMemoryType =
  'user' | 'feedback' | 'project' | 'reference';

/** One memory file: its YAML frontmatter and its Markdown body. */
export interface ClaudeCodeMemory {
  readonly path: string;
  readonly name: string;
  readonly description: string;
  readonly type: ClaudeCodeMemoryType;
  /** The text after the closing `---`, without the blank lines that separate it from the frontmatter: Claude Code strips them when it rewrites a memory. */
  readonly body: string;
  /** `metadata` (the current template: `metadata.type`) or `flat` (the older one: a top-level `type`). */
  readonly layout: 'metadata' | 'flat';
  /** The session that created it; undefined on files the CLI never stamped. */
  readonly originSessionId: string | undefined;
  /** The time the CLI stamped on its last write; undefined on files it never stamped. */
  readonly modified: Date | undefined;
  /** The file's mtime. */
  readonly changed: Date;
  /** The parsed frontmatter as written, for keys this type does not name (claudeCodeItem, typedTurn, …). */
  readonly frontmatter: Readonly<Record<string, unknown>>;
}

/** A memory folder's `MEMORY.md`, one line per memory. */
export interface ClaudeCodeMemoryIndex {
  readonly path: string;
  readonly text: string;
  /** The part the CLI loads into a session: the trimmed text cut to its first 200 lines and 25,000 characters, at a line end. */
  readonly loaded: string;
}

export interface ClaudeCodeMemoryRead {
  readonly memories: readonly ClaudeCodeMemory[];
  readonly index: ClaudeCodeMemoryIndex | undefined;
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * One thing a trajectory did to a file of the folder. `trajectoryId` names
 * the trajectory that holds the step: the session's (its `trajectory_id`, or
 * its `session_id` when it has none, as a main transcript has none) or an
 * embedded subagent's. Only a write carries text.
 */
export type ClaudeCodeMemoryActivity =
  | {
      /** A `Read` call that succeeded. */
      readonly kind: 'read';
      readonly path: string;
      readonly trajectoryId: string;
      readonly stepId: number;
      readonly toolCallId: string;
    }
  | {
      /** A `relevant_memories` attachment: the CLI put the memory in context; no tool call made it. */
      readonly kind: 'recalled';
      readonly path: string;
      readonly trajectoryId: string;
      readonly stepId: number;
    }
  | {
      /** A `Write` that made a new file (`created`) or replaced one (`updated`). */
      readonly kind: 'created' | 'updated';
      readonly path: string;
      readonly trajectoryId: string;
      readonly stepId: number;
      readonly toolCallId: string;
      /** The text that reached disk: `toolUseResult.content`, as the CLI stamped it, never the tool input. */
      readonly after: string;
      /** `toolUseResult.originalFile`; null for a new file or one too large to keep. */
      readonly before: string | null;
    }
  | {
      /** An `Edit`. */
      readonly kind: 'edited';
      readonly path: string;
      readonly trajectoryId: string;
      readonly stepId: number;
      readonly toolCallId: string;
      /**
       * `originalFile` with the result's `structuredPatch` applied, which holds
       * the CLI's stamp as well as the edit. Null when the text that reached
       * disk is unknown: the result kept no `originalFile`, or its patch does
       * not apply to it (the CLI shows tabs as spaces in the patch).
       */
      readonly after: string | null;
      /** `toolUseResult.originalFile`; null when the CLI did not keep it. */
      readonly before: string | null;
    };

const INDEX = 'MEMORY.md';
/** Claude Code 2.1.335 loads at most this many lines of `MEMORY.md`… */
const INDEX_LINES = 200;
/** …and at most this many characters (`string.length`, which the CLI calls bytes). */
const INDEX_CHARACTERS = 25_000;
const TYPES: readonly ClaudeCodeMemoryType[] = [
  'user',
  'feedback',
  'project',
  'reference',
];
const FENCE = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

/**
 * One Claude Code auto-memory folder: its `*.md` memories and its `MEMORY.md`
 * index. It opens at a path the caller gives (ADR 0005), because
 * `autoMemoryDirectory` can move the folder out of the store.
 */
export class ClaudeCodeMemoryFolder {
  readonly path: string;

  constructor(options: { path: string }) {
    this.path = options.path;
  }

  /**
   * Every `*.md` file directly in the folder, sorted by name. `MEMORY.md` is
   * the index; other `MEMORY*.md` files are skipped, as are subfolders
   * (`team/`, `logs/`, …), as Claude Code skips them. A file that fails to
   * parse is a diagnostic, never a record (ADR 0011).
   */
  async read(): Promise<ClaudeCodeMemoryRead> {
    const entries = await readdir(this.path, { withFileTypes: true });
    const memories: ClaudeCodeMemory[] = [];
    const diagnostics: Diagnostic[] = [];
    let index: ClaudeCodeMemoryIndex | undefined;
    for (const entry of entries.toSorted((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const path = join(this.path, entry.name);
      if (entry.name === INDEX) {
        const text = await readFile(path, 'utf8');
        index = { path, text, loaded: loadedPart(text) };
        continue;
      }
      if (entry.name.startsWith('MEMORY')) continue;
      const [text, info] = await Promise.all([
        readFile(path, 'utf8'),
        stat(path),
      ]);
      const parsed = parseMemory(path, text, info.mtime);
      if ('code' in parsed) diagnostics.push(parsed);
      else memories.push(parsed);
    }
    return { memories, index, diagnostics };
  }

  /**
   * What one trajectory did to this folder's files: its steps in order, then
   * each embedded subagent's, depth first. A file is in the folder when its
   * absolute path is a `*.md` directly inside `path`. Writes and edits come
   * from the stamped `toolUseResult`, never the tool input; an errored call,
   * a `staged` write (not written) and a call with no result are no event.
   * A write whose `before` differs from the previous write's `after` for that
   * file (in step time) is a `memory_changed_outside_tools` diagnostic.
   */
  activity(trajectory: Trajectory): {
    events: ClaudeCodeMemoryActivity[];
    diagnostics: Diagnostic[];
  } {
    const folder = resolve(this.path);
    const events: ClaudeCodeMemoryActivity[] = [];
    const writes: { event: Written; timestamp: string }[] = [];
    for (const { trajectoryId, step } of stepsOf(trajectory)) {
      for (const event of stepActivity(step, trajectoryId, folder)) {
        events.push(event);
        if (event.kind !== 'read' && event.kind !== 'recalled') {
          writes.push({ event, timestamp: step.timestamp ?? '' });
        }
      }
    }
    return { events, diagnostics: changedOutsideTools(writes) };
  }
}

type Written = Extract<ClaudeCodeMemoryActivity, { after: unknown }>;

/** Every step of a trajectory and of its embedded subagents, with the id of the trajectory that holds it. */
function* stepsOf(
  trajectory: Trajectory,
): Generator<{ trajectoryId: string; step: Step }> {
  const trajectoryId = trajectory.trajectory_id ?? trajectory.session_id;
  if (trajectoryId == null) {
    throw new TypeError(
      'the trajectory has neither a trajectory_id nor a session_id',
    );
  }
  for (const step of trajectory.steps) yield { trajectoryId, step };
  for (const subagent of trajectory.subagent_trajectories ?? []) {
    yield* stepsOf(subagent);
  }
}

function stepActivity(
  step: Step,
  trajectoryId: string,
  folder: string,
): ClaudeCodeMemoryActivity[] {
  if (step.source === 'system') {
    const attachment = record(claudeCodeOf(step.extra)?.attachment);
    if (attachment?.type !== 'relevant_memories') return [];
    const memories = Array.isArray(attachment.memories)
      ? attachment.memories
      : [];
    return memories.flatMap((memory): ClaudeCodeMemoryActivity[] => {
      const path = inFolder(record(memory)?.path, folder);
      return path === undefined
        ? []
        : [{ kind: 'recalled', path, trajectoryId, stepId: step.step_id }];
    });
  }
  if (step.source !== 'agent') return [];
  return (step.tool_calls ?? []).flatMap((call) => {
    const path = inFolder(call.arguments.file_path, folder);
    if (path === undefined) return [];
    const event = callActivity(step, call.tool_call_id, call.function_name);
    return event === undefined
      ? []
      : [{ ...event, path, trajectoryId, stepId: step.step_id }];
  });
}

type Located = 'path' | 'trajectoryId' | 'stepId';
type Unlocated<T> = T extends unknown ? Omit<T, Located> : never;

/** One call's event, from its result; undefined when the call made none. */
function callActivity(
  step: AgentStep,
  toolCallId: string,
  tool: string,
): Unlocated<ClaudeCodeMemoryActivity> | undefined {
  const claudeCode = claudeCodeOf(
    step.observation?.results.find(
      (result) => result.source_call_id === toolCallId,
    )?.extra,
  );
  if (claudeCode === undefined || claudeCode.is_error === true) {
    return undefined;
  }
  if (tool === 'Read') return { kind: 'read', toolCallId };
  const result = record(claudeCode.tool_use_result);
  if (result === undefined) return undefined;
  const before =
    typeof result.originalFile === 'string' ? result.originalFile : null;
  if (tool === 'Write') {
    if (
      result.staged === true ||
      typeof result.content !== 'string' ||
      (result.type !== 'create' && result.type !== 'update')
    ) {
      return undefined;
    }
    return {
      kind: result.type === 'create' ? 'created' : 'updated',
      toolCallId,
      after: result.content,
      before,
    };
  }
  if (tool === 'Edit') {
    const after =
      before !== null && Array.isArray(result.structuredPatch)
        ? (applyPatch(before, result.structuredPatch) ?? null)
        : null;
    return { kind: 'edited', toolCallId, after, before };
  }
  return undefined;
}

/** The resolved path when it is a `*.md` directly inside the folder. */
function inFolder(value: unknown, folder: string): string | undefined {
  if (typeof value !== 'string' || !isAbsolute(value)) return undefined;
  const path = resolve(value);
  return path.endsWith('.md') && dirname(path) === folder ? path : undefined;
}

/**
 * Applies the CLI's `structuredPatch` (jsdiff hunks) to `text`. Undefined
 * when a context or removed line does not match the text, or a hunk carries a
 * no-newline marker, so the result would be a guess.
 */
function applyPatch(text: string, hunks: unknown[]): string | undefined {
  const lines = text.split('\n');
  const out: string[] = [];
  let at = 0;
  for (const value of hunks) {
    const hunk = record(value);
    if (
      typeof hunk?.oldStart !== 'number' ||
      typeof hunk.oldLines !== 'number' ||
      !Array.isArray(hunk.lines)
    ) {
      return undefined;
    }
    const start = hunk.oldLines === 0 ? hunk.oldStart : hunk.oldStart - 1;
    if (start < at || start > lines.length) return undefined;
    out.push(...lines.slice(at, start));
    at = start;
    for (const line of hunk.lines) {
      if (typeof line !== 'string') return undefined;
      const body = line.slice(1);
      if (line.startsWith('+')) {
        out.push(body);
      } else if (line.startsWith('-') || line.startsWith(' ')) {
        if (lines[at] !== body) return undefined;
        if (line.startsWith(' ')) out.push(body);
        at++;
      } else {
        return undefined;
      }
    }
  }
  out.push(...lines.slice(at));
  return out.join('\n');
}

/**
 * For each file, in step time (the walk order breaks ties), a write whose
 * `before` differs from the previous write's `after`: something outside the
 * tools changed the file in between. A write with an unknown side compares
 * nothing.
 */
function changedOutsideTools(
  writes: { event: Written; timestamp: string }[],
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const last = new Map<string, Written>();
  for (const { event } of writes.toSorted((a, b) =>
    a.timestamp.localeCompare(b.timestamp),
  )) {
    const previous = last.get(event.path);
    if (
      previous?.after != null &&
      event.before !== null &&
      event.before !== previous.after
    ) {
      diagnostics.push({
        code: 'memory_changed_outside_tools',
        path: event.path,
        message: `the file changed outside the tools between step ${previous.stepId} of ${previous.trajectoryId} and step ${event.stepId} of ${event.trajectoryId}: the later write's before is not the earlier write's after`,
      });
    }
    last.set(event.path, event);
  }
  return diagnostics;
}

function claudeCodeOf(
  extra: Record<string, unknown> | null | undefined,
): Record<string, unknown> | undefined {
  return record(extra?.claude_code);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function parseMemory(
  path: string,
  text: string,
  changed: Date,
): ClaudeCodeMemory | Diagnostic {
  const content = text.replace(/^\uFEFF/, '');
  const fence = FENCE.exec(content);
  if (fence === null) {
    return {
      code: 'invalid_memory_frontmatter',
      path,
      message: 'the file does not open with a --- fenced frontmatter block',
    };
  }
  let frontmatter: unknown;
  try {
    frontmatter = YAML.parse(fence[1] ?? '');
  } catch (error) {
    return {
      code: 'invalid_memory_frontmatter',
      path,
      message: `the frontmatter is not valid YAML: ${Error.isError(error) ? error.message : String(error)}`,
    };
  }
  if (!isRecord(frontmatter)) {
    return {
      code: 'invalid_memory_frontmatter',
      path,
      message: 'the frontmatter is not a YAML mapping',
    };
  }

  const metadata = isRecord(frontmatter.metadata)
    ? frontmatter.metadata
    : undefined;
  const layout =
    metadata !== undefined && 'type' in metadata ? 'metadata' : 'flat';
  const stamps = layout === 'metadata' ? metadata : frontmatter;
  const { name, description } = frontmatter;
  const type = stamps?.type;

  if (typeof name !== 'string' || name.trim() === '') {
    return field(path, 'name is missing or empty');
  }
  if (typeof description !== 'string' || description.trim() === '') {
    return field(path, 'description is missing or empty');
  }
  if (!isMemoryType(type)) {
    return field(
      path,
      `type ${JSON.stringify(type)} is not user, feedback, project or reference`,
    );
  }

  return {
    path,
    name,
    description,
    type,
    body: content.slice(fence[0].length).replace(/^\n+/, ''),
    layout,
    originSessionId:
      typeof stamps?.originSessionId === 'string'
        ? stamps.originSessionId
        : undefined,
    modified: toDate(stamps?.modified),
    changed,
    frontmatter,
  };
}

function field(path: string, message: string): Diagnostic {
  return { code: 'invalid_memory_field', path, message };
}

/** A stamp the YAML holds as a string (or a Date, under a timestamp schema); undefined when it names no time. */
function toDate(value: unknown): Date | undefined {
  if (value instanceof Date) return value;
  if (typeof value !== 'string') return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/**
 * What Claude Code 2.1.335 loads of `MEMORY.md`: the trimmed text, cut to its
 * first 200 lines, then cut at the last line end before 25,000 characters.
 */
function loadedPart(text: string): string {
  const trimmed = text.trim();
  let loaded = trimmed.split('\n').slice(0, INDEX_LINES).join('\n');
  if (loaded.length > INDEX_CHARACTERS) {
    const cut = loaded.lastIndexOf('\n', INDEX_CHARACTERS);
    loaded = loaded.slice(0, cut > 0 ? cut : INDEX_CHARACTERS);
  }
  return loaded;
}

function isMemoryType(value: unknown): value is ClaudeCodeMemoryType {
  return TYPES.some((type) => type === value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
