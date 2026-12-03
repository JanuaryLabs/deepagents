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
  const [, timestamp, threadId, rolloutId] =
    ROLLOUT_FILE_NAME.exec(name.replace(/\.zst$/, '')) ?? [];
  if (!timestamp || !threadId) return undefined;
  return { timestamp, threadId, rolloutId: rolloutId ?? threadId };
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
}

/** A `session_meta` payload's fields; a `thread_spawn` source fills the subagent fields older rollouts lack. */
export function parseSessionMeta(
  payload: Record<string, unknown>,
): SessionMeta {
  const spawn = record(record(record(payload.source)?.subagent)?.thread_spawn);
  const base = record(payload.history_base);
  const baseId = text(base?.thread_id);
  const baseEnd = numberOf(base?.end_ordinal_exclusive);
  return {
    threadId: text(payload.id),
    sessionId: text(payload.session_id),
    parentThreadId:
      text(payload.parent_thread_id) ?? text(spawn?.parent_thread_id),
    forkedFromId: text(payload.forked_from_id),
    cwd: text(payload.cwd),
    originator: text(payload.originator),
    cliVersion: text(payload.cli_version),
    source: describeSource(payload.source),
    agentNickname: text(payload.agent_nickname) ?? text(spawn?.agent_nickname),
    agentRole: text(payload.agent_role) ?? text(spawn?.agent_role),
    agentPath: text(payload.agent_path) ?? text(spawn?.agent_path),
    spawnDepth: numberOf(spawn?.depth),
    gitBranch: text(record(payload.git)?.branch),
    historyBase:
      baseId !== undefined && baseEnd !== undefined
        ? { rolloutId: baseId, endOrdinalExclusive: baseEnd }
        : undefined,
    subagentHistoryStartOrdinal: numberOf(
      payload.subagent_history_start_ordinal,
    ),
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
  const [variant, value] = Object.entries(record(source) ?? {})[0] ?? [];
  if (variant === undefined) return undefined;
  const detail =
    typeof value === 'string' ? value : Object.keys(record(value) ?? {})[0];
  return detail === undefined ? variant : `${variant}_${detail}`;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
