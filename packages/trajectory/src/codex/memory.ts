import { MissingError, open } from '@zukhruf/sqlite-open';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import type { Diagnostic } from '../adapter.ts';
import { rolloutText } from './rollout.ts';
import type { CodexSubagentThread, CodexThread } from './thread.ts';

/** A Codex memory version: v1 keeps a raw memory per thread and requires `MEMORY.md`; v2 keeps neither. */
export type CodexMemoryVersion = 'v1' | 'v2';

/** What every Codex memory record holds: one row of `stage1_outputs`. */
export interface CodexThreadMemoryBase {
  /** The thread the record summarises; `CodexStore.thread()` finds its rollouts. */
  readonly threadId: string;
  readonly rolloutSummary: string;
  /** `rollout_slug`; undefined when Codex wrote none or an empty one. */
  readonly slug: string | undefined;
  /** The thread's last change that the record covers. */
  readonly sourceUpdatedAt: Date;
  readonly generatedAt: Date;
  /** How many agent messages cited the record; 0 when none has. */
  readonly usageCount: number;
  /** When an agent message last cited the record; undefined when none has. */
  readonly lastUsage: Date | undefined;
}

/** One thread's Codex memory record; only a v1 record has a raw memory. */
export type CodexThreadMemory =
  | (CodexThreadMemoryBase & {
      readonly version: 'v1';
      readonly rawMemory: string;
    })
  | (CodexThreadMemoryBase & { readonly version: 'v2' });

/** One entry of an agent message's `memory_citation`: lines of a memory file that the message used. */
export interface CodexMemoryCitation {
  /** As Codex wrote it: relative to the bank's folder, such as `MEMORY.md`. */
  readonly path: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly note: string;
  /** The message's `rolloutIds`: the threads whose memory records it used. */
  readonly threadIds: readonly string[];
}

/**
 * One version of Codex memory: its sqlite database (`stage1_outputs`, one row
 * per thread) and its folder of model-written files. It opens at the paths the
 * caller gives (ADR 0005); `CodexStore.memories()` gives the default ones.
 */
export class CodexMemoryBank {
  readonly version: CodexMemoryVersion;
  readonly database: string;
  readonly folder: string;

  constructor(options: {
    version: CodexMemoryVersion;
    database: string;
    folder: string;
  }) {
    this.version = options.version;
    this.database = options.database;
    this.folder = options.folder;
  }

  /**
   * Every row of `stage1_outputs`, newest `source_updated_at` first, as Codex
   * orders them. A missing database is no thread. A row that does not fit
   * the version's record (a blank summary, a v1 row without its raw memory,
   * a time that is not whole seconds) is an `invalid_memory_row` diagnostic,
   * never a record (ADR 0011).
   */
  async threads(): Promise<{
    threads: CodexThreadMemory[];
    diagnostics: Diagnostic[];
  }> {
    const threads: CodexThreadMemory[] = [];
    const diagnostics: Diagnostic[] = [];
    for (const row of this.#rows()) {
      const parsed = this.#record(row);
      if (typeof parsed === 'string') {
        diagnostics.push({
          code: 'invalid_memory_row',
          path: this.database,
          message: `thread ${String(row.thread_id)}: ${parsed}`,
        });
      } else {
        threads.push(parsed);
      }
    }
    return { threads, diagnostics };
  }

  /** `memory_summary.md`, the text Codex puts into each session; undefined before the first consolidation. */
  summary(): Promise<string | undefined> {
    return optionalText(join(this.folder, 'memory_summary.md'));
  }

  /** `MEMORY.md`, written by Codex's consolidation agent; v1 requires it, v2 may have none. */
  handbook(): Promise<string | undefined> {
    return optionalText(join(this.folder, 'MEMORY.md'));
  }

  /**
   * The citations in one thread's own rollouts (not its subagents': pass a
   * subagent to read its), in file order. Codex writes them on agent
   * messages: an `item_completed` `AgentMessage` item, or an `agent_message`
   * event in a legacy rollout. A line that does not parse is an
   * `invalid_json_line` (`partial_last_line` at the end) and an entry that
   * does not fit is an `invalid_memory_citation` diagnostic. A rollout that
   * cannot be read throws `SessionReadError`.
   */
  async citations(thread: CodexThread | CodexSubagentThread): Promise<{
    citations: CodexMemoryCitation[];
    diagnostics: Diagnostic[];
  }> {
    const citations: CodexMemoryCitation[] = [];
    const diagnostics: Diagnostic[] = [];
    for (const path of thread.rolloutPaths) {
      const lines = (await rolloutText(path)).split('\n');
      while (lines.at(-1) === '') lines.pop();
      for (const [index, text] of lines.entries()) {
        if (!text.includes('"memory_citation"')) continue;
        const line = index + 1;
        let entry: unknown;
        try {
          entry = JSON.parse(text);
        } catch {
          diagnostics.push({
            code:
              line === lines.length ? 'partial_last_line' : 'invalid_json_line',
            path,
            line,
            message: 'the line does not parse as JSON',
          });
          continue;
        }
        const parsed = new CitingLine(entry).citations();
        if (parsed === undefined) continue;
        if (typeof parsed === 'string') {
          diagnostics.push({
            code: 'invalid_memory_citation',
            path,
            line,
            message: parsed,
          });
        } else {
          citations.push(...parsed);
        }
      }
    }
    return { citations, diagnostics };
  }

  /** The rows, read in one read-only connection that closes before it returns. */
  #rows(): Record<string, unknown>[] {
    using database = this.#open();
    if (database === undefined) return [];
    return database
      .prepare(
        `SELECT thread_id, source_updated_at, raw_memory, rollout_summary,
                rollout_slug, generated_at, usage_count, last_usage
           FROM stage1_outputs
          ORDER BY source_updated_at DESC, thread_id DESC`,
      )
      .all();
  }

  /** A read-only connection; undefined when the database file or its folder is not there. */
  #open(): DatabaseSync | undefined {
    try {
      return open(this.database, { readOnly: true });
    } catch (error) {
      if (error instanceof MissingError) return undefined;
      throw error;
    }
  }

  /** The row as this version's record, or why it is not one. */
  #record(row: Record<string, unknown>): CodexThreadMemory | string {
    const threadId = row.thread_id;
    if (typeof threadId !== 'string' || threadId === '') {
      return 'thread_id is not a non-empty text';
    }
    const summary = row.rollout_summary;
    if (typeof summary !== 'string' || summary.trim() === '') {
      return 'rollout_summary is missing or blank';
    }
    const slug = row.rollout_slug;
    if (slug !== null && typeof slug !== 'string') {
      return 'rollout_slug is not text';
    }
    const sourceUpdatedAt = seconds(row.source_updated_at);
    const generatedAt = seconds(row.generated_at);
    if (sourceUpdatedAt === undefined || generatedAt === undefined) {
      return 'source_updated_at or generated_at is not whole Unix seconds';
    }
    const lastUsage = row.last_usage === null ? null : seconds(row.last_usage);
    if (lastUsage === undefined) return 'last_usage is not whole Unix seconds';
    const usageCount = row.usage_count ?? 0;
    if (!isCount(usageCount)) {
      return 'usage_count is not a count';
    }
    const base: CodexThreadMemoryBase = {
      threadId,
      rolloutSummary: summary,
      slug: slug === null || slug === '' ? undefined : slug,
      sourceUpdatedAt,
      generatedAt,
      usageCount,
      lastUsage: lastUsage ?? undefined,
    };
    if (this.version === 'v2') return { ...base, version: 'v2' };
    const rawMemory = row.raw_memory;
    if (typeof rawMemory !== 'string' || rawMemory.trim() === '') {
      return 'a v1 row without its raw_memory';
    }
    return { ...base, version: 'v1', rawMemory };
  }
}

/** Unix seconds as a date; undefined when the value is not a whole number. */
function seconds(value: unknown): Date | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value)
    ? new Date(value * 1000)
    : undefined;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

async function optionalText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/** A rollout line that may hold an agent message's `memory_citation`, paginated (`item_completed`) or legacy (`agent_message`). */
class CitingLine {
  readonly #entry: unknown;

  constructor(entry: unknown) {
    this.#entry = entry;
  }

  /**
   * `{ entries: [{ path, lineStart, lineEnd, note }], rolloutIds }` as one
   * citation per entry, or why it is not one; undefined for any other line,
   * or a message without a citation.
   */
  citations(): CodexMemoryCitation[] | string | undefined {
    const value = this.#citation();
    if (value === undefined) return undefined;
    if (!isRecord(value) || !Array.isArray(value.entries)) {
      return 'memory_citation has no entries list';
    }
    const ids = value.rolloutIds;
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
      return 'memory_citation.rolloutIds is not a list of texts';
    }
    const threadIds: readonly string[] = ids;
    const citations: CodexMemoryCitation[] = [];
    for (const entry of value.entries) {
      if (
        !isRecord(entry) ||
        typeof entry.path !== 'string' ||
        !isCount(entry.lineStart) ||
        !isCount(entry.lineEnd) ||
        typeof entry.note !== 'string'
      ) {
        return 'a memory_citation entry lacks path, lineStart, lineEnd or note';
      }
      citations.push({
        path: entry.path,
        lineStart: entry.lineStart,
        lineEnd: entry.lineEnd,
        note: entry.note,
        threadIds,
      });
    }
    return citations;
  }

  #citation(): unknown {
    const entry = this.#entry;
    if (!isRecord(entry) || entry.type !== 'event_msg') return undefined;
    const payload = entry.payload;
    if (!isRecord(payload)) return undefined;
    if (payload.type === 'agent_message') {
      return payload.memory_citation ?? undefined;
    }
    if (payload.type === 'item_completed') {
      const item = payload.item;
      if (isRecord(item) && item.type === 'AgentMessage') {
        return item.memory_citation ?? undefined;
      }
    }
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
