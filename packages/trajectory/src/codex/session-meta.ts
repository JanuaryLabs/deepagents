/** The folders under a Codex home that hold rollouts. */
export const CODEX_ROLLOUT_DIRS = ['sessions', 'archived_sessions'] as const;

const UUID =
  '[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}';

/**
 * `rollout-<time>-<threadId>.jsonl`, or `…-<threadId>_<rolloutId>.jsonl` for
 * a file a revert wrote. A `.zst` suffix is stripped before the match.
 */
const ROLLOUT_FILE_NAME = new RegExp(
  `^rollout-(\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2})-(${UUID})(?:_(${UUID}))?\\.jsonl$`,
);

export interface RolloutFileName {
  timestamp: string;
  threadId: string;
  /** The thread id for the original rollout; the revert's own id after `_`. */
  rolloutId: string;
}

export function parseRolloutFileName(
  name: string,
): RolloutFileName | undefined {
  const match = ROLLOUT_FILE_NAME.exec(name.replace(/\.zst$/, '')) ?? [];
  const [, timestamp, threadId] = match;
  if (!timestamp || !threadId) return undefined;
  return { timestamp, threadId, rolloutId: match.at(3) ?? threadId };
}

/** The fields of a rollout's `session_meta` that the store and the adapter read. */
export interface SessionMeta {
  threadId: string | undefined;
  /** The root thread's id; older rollouts have none. */
  sessionId: string | undefined;
  parentThreadId: string | undefined;
  forkedFromId: string | undefined;
  cwd: string | undefined;
  originator: string | undefined;
  cliVersion: string | undefined;
  /** Codex's `SessionSource` as its `Display` writes it: `exec`, `vscode`, `subagent_thread_spawn`, … */
  source: string | undefined;
  agentNickname: string | undefined;
  agentRole: string | undefined;
  agentPath: string | undefined;
  spawnDepth: number | undefined;
  gitBranch: string | undefined;
  /** The rollout this file continues after a revert, with its exclusive end. */
  historyBase: { rolloutId: string; endOrdinalExclusive: number } | undefined;
  /** Lines before this ordinal are history a subagent inherited from its parent. */
  subagentHistoryStartOrdinal: number | undefined;
  /** When Codex started the rollout, in UTC: the instant its file name gives in the writer's local time. */
  timestamp: string | undefined;
}

/** A `session_meta` payload's fields; a `thread_spawn` source fills the subagent fields older rollouts lack. */
export function parseSessionMeta(
  payload: Record<string, unknown>,
): SessionMeta {
  const fields = new MetaObject(payload);
  const spawn = fields
    .object('source')
    .object('subagent')
    .object('thread_spawn');
  const base = fields.object('history_base');
  const baseId = base.text('thread_id');
  const baseEnd = base.number('end_ordinal_exclusive');
  return {
    threadId: fields.text('id'),
    sessionId: fields.text('session_id'),
    parentThreadId:
      fields.text('parent_thread_id') ?? spawn.text('parent_thread_id'),
    forkedFromId: fields.text('forked_from_id'),
    cwd: fields.text('cwd'),
    originator: fields.text('originator'),
    cliVersion: fields.text('cli_version'),
    source: describeSource(payload.source),
    agentNickname:
      fields.text('agent_nickname') ?? spawn.text('agent_nickname'),
    agentRole: fields.text('agent_role') ?? spawn.text('agent_role'),
    agentPath: fields.text('agent_path') ?? spawn.text('agent_path'),
    spawnDepth: spawn.number('depth'),
    gitBranch: fields.object('git').text('branch'),
    historyBase:
      baseId !== undefined && baseEnd !== undefined
        ? { rolloutId: baseId, endOrdinalExclusive: baseEnd }
        : undefined,
    subagentHistoryStartOrdinal: fields.number(
      'subagent_history_start_ordinal',
    ),
    timestamp: fields.text('timestamp'),
  };
}

/** A rollout line's `session_meta`, or undefined when the line is not one. */
export function parseSessionMetaLine(
  line: string | null,
): SessionMeta | undefined {
  if (line === null) return undefined;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return undefined;
  }
  const payload = record(record(entry)?.payload);
  return record(entry)?.type === 'session_meta' && payload
    ? parseSessionMeta(payload)
    : undefined;
}

/** Serde's externally tagged `SessionSource` flattened as Codex's `Display` does: `{subagent:{thread_spawn:…}}` is `subagent_thread_spawn`. */
function describeSource(source: unknown): string | undefined {
  const plain = text(source);
  if (plain !== undefined) return plain;
  const tagged = Object.entries(record(source) ?? {}).at(0);
  if (tagged === undefined) return undefined;
  const [variant, value] = tagged;
  const detail =
    typeof value === 'string' ? value : Object.keys(record(value) ?? {}).at(0);
  return detail === undefined ? variant : `${variant}_${detail}`;
}

/** A JSON object of a `session_meta` payload, read field by field; a field that is not an object reads as an empty one. */
class MetaObject {
  readonly #fields: Record<string, unknown>;

  constructor(value: unknown) {
    this.#fields = isRecord(value) ? value : {};
  }

  /** A non-empty string field. */
  text(key: string): string | undefined {
    return text(this.#fields[key]);
  }

  /** A finite number field. */
  number(key: string): number | undefined {
    const value = this.#fields[key];
    return typeof value === 'number' && Number.isFinite(value)
      ? value
      : undefined;
  }

  object(key: string): MetaObject {
    return new MetaObject(this.#fields[key]);
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
