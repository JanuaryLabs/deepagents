import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';

import type { Diagnostic } from '../adapter.ts';

/** The kinds of memory Claude Code's memory guidelines name. */
export type ClaudeCodeMemoryType =
  'user' | 'feedback' | 'project' | 'reference';

/** One memory file: its YAML frontmatter and its Markdown body. */
export interface ClaudeCodeMemory {
  readonly path: string;
  readonly name: string;
  readonly description: string;
  readonly type: ClaudeCodeMemoryType;
  /** The text after the closing `---`, as written. */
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
      message: `the frontmatter is not valid YAML: ${error instanceof Error ? error.message : String(error)}`,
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
    body: content.slice(fence[0].length),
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
