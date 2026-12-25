import { basename } from 'node:path';

import type {
  Adapter,
  Diagnostic,
  ReadOptions,
  ReadResult,
} from '../adapter.ts';
import {
  ATIF_SCHEMA_VERSION,
  type AgentStep,
  type Extra,
  type FinalMetrics,
  type Metrics,
  type ObservationResult,
  type Step,
  type ToolCall,
  type Trajectory,
} from '../atif.ts';
import { SessionReadError } from '../errors.ts';
import { codexFacts } from './facts.ts';
import { rolloutText } from './rollout.ts';
import {
  type SessionMeta,
  parseRolloutFileName,
  parseSessionMeta,
  parseSessionMetaLine,
} from './session-meta.ts';
import type { CodexThread } from './thread.ts';

type Entry = Record<string, unknown>;

/**
 * Reads a Codex thread into an ATIF v1.8 trajectory from its raw rollout
 * lines, as the Claude Code adapter reads a transcript (ADR 0004, ADR 0003's
 * 2026-12-04 status): each line becomes a step, feeds one (metrics, errors,
 * durations, spawn links) or is a counted diagnostic. Agent steps, tool
 * pairing, errors and metrics follow the rules of meticulous 3.2.0, which
 * this adapter replaced.
 */
export class CodexAdapter implements Adapter<CodexThread> {
  readonly agent = 'codex';
  readonly facts = codexFacts;

  async read(
    thread: CodexThread,
    options: ReadOptions = {},
  ): Promise<ReadResult> {
    const root = readThread(
      await Promise.all(thread.rolloutPaths.map(rolloutFile)),
      { sessionId: thread.threadId, trajectoryId: undefined },
    );
    const rootTrajectory = root.trajectory;
    if (!rootTrajectory) {
      throw new SessionReadError(
        thread.rolloutPaths[0] ?? thread.threadId,
        'the rollout holds no step',
      );
    }
    const subagents =
      options.subagents === false
        ? []
        : await Promise.all(
            thread.subagents.map(async (subagent) => ({
              threadId: subagent.threadId,
              read: readThread(
                await Promise.all(subagent.rolloutPaths.map(rolloutFile)),
                {
                  sessionId: thread.threadId,
                  trajectoryId: `agent-${subagent.threadId}`,
                },
              ),
            })),
          );
    const embedded = subagents.flatMap(({ threadId, read }) =>
      read.trajectory
        ? [
            {
              threadId,
              read,
              trajectory: subagentTrajectory(threadId, read.trajectory, read),
            },
          ]
        : [],
    );
    linkSubagents(root, rootTrajectory, embedded, thread.threadId);

    const all = [rootTrajectory, ...embedded.map((sub) => sub.trajectory)];
    const totals = all.map((trajectory) => sumTokens(trajectory.steps));
    const meta = root.meta;
    const trajectory: Trajectory = {
      ...rootTrajectory,
      ...(options.run
        ? {
            session_id: options.run.id,
            ...(options.run.continuedBy !== undefined &&
            options.run.continuedBy !== ''
              ? { continued_trajectory_ref: options.run.continuedBy }
              : {}),
          }
        : {}),
      final_metrics: {
        total_prompt_tokens: sum(totals, 'prompt'),
        total_completion_tokens: sum(totals, 'completion'),
        total_cached_tokens: sum(totals, 'cached'),
        total_steps: rootTrajectory.steps.length,
        extra: {
          codex: {
            includes_subagent_trajectories: true,
            total_cache_creation_tokens: sum(totals, 'cacheCreation'),
            total_steps_including_subagents: all.reduce(
              (count, each) => count + each.steps.length,
              0,
            ),
          },
        },
      },
      extra: {
        codex: {
          ...malformedLines(root),
          cwd: root.cwd ?? null,
          gitBranch: root.gitBranches.at(-1) ?? null,
          title: titleFromPrompt(firstPrompt(rootTrajectory.steps)),
          originator: meta?.originator ?? null,
          source: meta?.source ?? null,
          ...(meta?.forkedFromId !== undefined && meta.forkedFromId !== ''
            ? { forked_from_id: meta.forkedFromId }
            : {}),
        },
      },
      ...(embedded.length > 0
        ? { subagent_trajectories: embedded.map((sub) => sub.trajectory) }
        : {}),
    };
    return {
      trajectory,
      diagnostics: [
        ...root.diagnostics,
        ...subagents.flatMap(({ read }) => read.diagnostics),
      ],
    };
  }
}

interface RolloutFile {
  path: string;
  rolloutId: string;
  text: string;
}

async function rolloutFile(path: string): Promise<RolloutFile> {
  return {
    path,
    rolloutId:
      parseRolloutFileName(basename(path))?.rolloutId ?? basename(path),
    text: await rolloutText(path),
  };
}

/** Where a line sits: its time, and whether it is inherited history (copied) or history a revert replaced. */
interface Position {
  timestamp: string | undefined;
  copied: boolean;
  reverted: boolean;
}

type Item =
  | {
      kind: 'turn-context';
      model: string | undefined;
      effort: string | undefined;
    }
  | { kind: 'turn-boundary' }
  | { kind: 'turn-aborted'; event: Entry }
  | {
      kind: 'user';
      text: string;
      originKind: string | undefined;
      codex: Entry | undefined;
    }
  | { kind: 'injected'; text: string; closes: boolean; codex: Entry }
  | { kind: 'compaction'; summary: string }
  | {
      kind: 'assistant';
      messageId: string | undefined;
      text: string;
      phase: string | undefined;
    }
  | { kind: 'reasoning'; summary: string; content: string; encrypted: boolean }
  | { kind: 'tool-call'; call: ToolCall; codex: Entry }
  | { kind: 'tool-output'; callId: string; content: string }
  | { kind: 'usage'; usage: TokenUsage; responseId: string | undefined };

type Positioned = Item & Position;

/** One model response's token counts, as a `token_usage_record` or a `token_count` event reports them. */
class TokenUsage {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteInputTokens: number;
  readonly outputTokens: number;
  readonly reasoningOutputTokens: number;
  readonly totalTokens: number;

  constructor(counts: {
    inputTokens: number;
    cachedInputTokens: number;
    cacheWriteInputTokens: number;
    outputTokens: number;
    reasoningOutputTokens: number;
    totalTokens: number;
  }) {
    this.inputTokens = counts.inputTokens;
    this.cachedInputTokens = counts.cachedInputTokens;
    this.cacheWriteInputTokens = counts.cacheWriteInputTokens;
    this.outputTokens = counts.outputTokens;
    this.reasoningOutputTokens = counts.reasoningOutputTokens;
    this.totalTokens = counts.totalTokens;
  }

  /** `input_tokens` includes the cached tokens, as ATIF's `prompt_tokens` does. The code assumes that it includes the cache-write tokens too, which is not proven from data (ADR 0013, amended 2026-12-25). */
  metrics(responseId: string | undefined): Metrics {
    return {
      prompt_tokens: this.inputTokens,
      completion_tokens: this.outputTokens,
      cached_tokens: this.cachedInputTokens,
      extra: {
        codex: {
          cache_creation_input_tokens: this.cacheWriteInputTokens,
          reasoning_output_tokens: this.reasoningOutputTokens,
          total_tokens: this.totalTokens,
          ...(responseId !== undefined && responseId !== ''
            ? { response_id: responseId }
            : {}),
        },
      },
    };
  }
}

/** What the event messages of one thread say about calls, read before any step is built. */
interface Events {
  usageRecordPending: boolean;
  lastTokenCountTotal: string | undefined;
  failedCallIds: Set<string>;
  durationMsByCallId: Map<string, number>;
  spawnCallIds: Map<string, string>;
  spawnAgentCallIds: Set<string>;
}

/** What the lines of one thread record about the thread itself. */
interface ThreadFacts {
  meta: SessionMeta | undefined;
  cliVersion: string | undefined;
  cwd: string | undefined;
  gitBranches: string[];
  malformed: number;
}

interface ThreadRead extends ThreadFacts {
  trajectory: Trajectory | undefined;
  diagnostics: Diagnostic[];
  spawnCallIds: Map<string, string>;
}

/** One thread's rollout files, the original first, as one leaf trajectory; no trajectory when they hold no step. */
function readThread(
  files: RolloutFile[],
  ids: { sessionId: string; trajectoryId: string | undefined },
): ThreadRead {
  const diagnostics: Diagnostic[] = [];
  const cutoffs = revertCutoffs(files);
  const reader = new RolloutReader();
  const { events, facts } = reader;
  const unmapped = new Map<string, number>();
  const items: Positioned[] = [];

  for (const file of files) {
    const revertedFrom = cutoffs.get(file.rolloutId);
    let copiedBefore: number | undefined;
    let sawSessionMeta = false;
    const lines = file.text.split('\n');
    for (const [index, raw] of lines.entries()) {
      if (raw.trim() === '') continue;
      const line = parseLine(raw);
      if (!line) {
        facts.malformed++;
        diagnostics.push(
          index === lines.length - 1
            ? {
                code: 'partial_last_line',
                path: file.path,
                line: index + 1,
                message:
                  'the last line is not yet a complete rollout line; Codex may still be writing it',
              }
            : {
                code: 'invalid_json_line',
                path: file.path,
                line: index + 1,
                message:
                  'the line is not a rollout line: JSON with a type and an object payload',
              },
        );
        continue;
      }
      const position: Position = {
        timestamp: line.timestamp,
        copied:
          line.ordinal !== undefined &&
          copiedBefore !== undefined &&
          line.ordinal < copiedBefore,
        reverted:
          line.ordinal !== undefined &&
          revertedFrom !== undefined &&
          line.ordinal >= revertedFrom,
      };
      if (line.type === 'session_meta' && !sawSessionMeta) {
        sawSessionMeta = true;
        const meta = parseSessionMeta(line.payload);
        copiedBefore = meta.subagentHistoryStartOrdinal;
        recordSessionMeta(facts, meta);
        continue;
      }
      const lineItems = reader.items(line);
      if (lineItems === undefined) {
        const key = unmappedKey(line);
        unmapped.set(key, (unmapped.get(key) ?? 0) + 1);
        continue;
      }
      for (const item of lineItems) {
        recordSpawnFromOutput(item, events);
        items.push({ ...item, ...position });
      }
    }
  }
  for (const [entryType, count] of unmapped) {
    diagnostics.push({
      code: 'unmapped_entry',
      path: files[0]?.path ?? ids.sessionId,
      entryType,
      count,
      message: `${count} ${entryType} lines carry nothing a step holds`,
    });
  }

  const steps = buildSteps(items, events);
  const first = steps.at(0);
  const leaf = new LeafSteps(steps);
  const model = leaf.model();
  return {
    ...facts,
    diagnostics,
    spawnCallIds: events.spawnCallIds,
    trajectory: first
      ? {
          schema_version: ATIF_SCHEMA_VERSION,
          session_id: ids.sessionId,
          ...(ids.trajectoryId !== undefined && ids.trajectoryId !== ''
            ? { trajectory_id: ids.trajectoryId }
            : {}),
          agent: {
            name: 'codex',
            version: facts.cliVersion ?? 'unknown',
            ...(model !== undefined && model !== ''
              ? { model_name: model }
              : {}),
          },
          steps: [first, ...steps.slice(1)],
          final_metrics: leaf.metrics(),
        }
      : undefined,
  };
}

/** The first file's `session_meta` is the thread's; the version is the last one any file names; branches in the order seen. */
function recordSessionMeta(facts: ThreadFacts, meta: SessionMeta): void {
  facts.meta ??= meta;
  facts.cliVersion = meta.cliVersion ?? facts.cliVersion;
  facts.cwd ??= meta.cwd;
  if (
    meta.gitBranch !== undefined &&
    meta.gitBranch !== '' &&
    !facts.gitBranches.includes(meta.gitBranch)
  ) {
    facts.gitBranches.push(meta.gitBranch);
  }
}

interface Line {
  type: string;
  payload: Entry;
  timestamp: string | undefined;
  ordinal: number | undefined;
}

/** A line with a non-empty `type` and an object `payload`; undefined for anything else. */
function parseLine(raw: string): Line | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const entry = record(value);
  const type = text(entry?.type);
  const payload = record(entry?.payload);
  if (!entry || type === undefined || !payload) return undefined;
  const timestamp = text(entry.timestamp);
  return {
    type,
    payload,
    timestamp:
      timestamp !== undefined && !Number.isNaN(Date.parse(timestamp))
        ? timestamp
        : undefined,
    ordinal: finite(entry.ordinal),
  };
}

function unmappedKey(line: Line): string {
  const subtype = text(line.payload.type);
  if (line.type === 'response_item' && subtype === 'message') {
    const role = text(line.payload.role);
    return role === undefined
      ? 'response_item:message'
      : `response_item:message:${role}`;
  }
  return subtype !== undefined &&
    (line.type === 'response_item' || line.type === 'event_msg')
    ? `${line.type}:${subtype}`
    : line.type;
}

/** Reads one thread's rollout lines into items, keeping what the lines say about calls and about the thread. */
class RolloutReader {
  readonly events: Events = {
    usageRecordPending: false,
    lastTokenCountTotal: undefined,
    failedCallIds: new Set(),
    durationMsByCallId: new Map(),
    spawnCallIds: new Map(),
    spawnAgentCallIds: new Set(),
  };
  readonly facts: ThreadFacts = {
    meta: undefined,
    cliVersion: undefined,
    cwd: undefined,
    gitBranches: [],
    malformed: 0,
  };
  /** How many items so far had no id of their own. */
  #synthetic = 0;

  /** The items one line gives; undefined when the line carries nothing a step holds. */
  items(line: Line): Item[] | undefined {
    const { payload } = line;
    switch (line.type) {
      case 'turn_context':
        this.facts.cwd ??= text(payload.cwd);
        return [
          {
            kind: 'turn-context',
            model: text(payload.model),
            effort: text(payload.effort),
          },
        ];
      case 'response_item':
        return responseItems(payload, () => this.#syntheticId());
      case 'event_msg':
        return eventItems(payload, this.events);
      case 'token_usage_record': {
        this.events.usageRecordPending = true;
        const usage = tokenUsage(payload.usage);
        return usage
          ? [{ kind: 'usage', usage, responseId: text(payload.response_id) }]
          : [];
      }
      case 'compacted':
        return [{ kind: 'compaction', summary: plain(payload.message) ?? '' }];
      case 'inter_agent_communication':
        return [
          {
            kind: 'user',
            text: plain(payload.content) ?? '',
            originKind: 'inter_agent_communication',
            codex: undefined,
          },
        ];
      default:
        return undefined;
    }
  }

  #syntheticId(): string {
    this.#synthetic += 1;
    return `codex-item-${this.#synthetic}`;
  }
}

function responseItems(
  item: Entry,
  syntheticId: () => string,
): Item[] | undefined {
  switch (item.type) {
    case 'message':
      return messageItems(item);
    case 'reasoning':
      return [
        {
          kind: 'reasoning',
          summary: contentToText(item.summary),
          content: contentToText(item.content),
          encrypted: text(item.encrypted_content) !== undefined,
        },
      ];
    case 'function_call':
      return toolCall(item, plain(item.call_id), {
        arguments: parseArguments(item.arguments),
        codex: definedOnly({ namespace: text(item.namespace) }),
      });
    case 'custom_tool_call':
      return toolCall(item, plain(item.call_id), {
        arguments: { input: plain(item.input) ?? '' },
        codex: definedOnly({ namespace: text(item.namespace) }),
      });
    case 'local_shell_call':
      return toolCall(item, plain(item.call_id) ?? plain(item.id), {
        name: 'local_shell',
        arguments: record(item.action) ?? {},
      });
    case 'tool_search_call':
      return toolCall(item, plain(item.call_id) ?? syntheticId(), {
        name: 'tool_search',
        arguments: record(item.arguments) ?? {},
      });
    case 'web_search_call':
      return toolCall(item, plain(item.id) ?? syntheticId(), {
        name: 'web_search',
        arguments: record(item.action) ?? {},
        codex: definedOnly({ status: text(item.status) }),
      });
    case 'image_generation_call': {
      const callId = plain(item.id) ?? syntheticId();
      return [
        ...toolCall(item, callId, {
          name: 'image_generation',
          arguments: definedOnly({ revised_prompt: text(item.revised_prompt) }),
        }),
        ...toolOutput(callId, IMAGE_PLACEHOLDER),
      ];
    }
    case 'function_call_output':
    case 'custom_tool_call_output':
      return toolOutput(plain(item.call_id), contentToText(item.output));
    case 'tool_search_output':
      return toolOutput(plain(item.call_id), describeTools(item.tools));
    case 'agent_message':
      return [
        {
          kind: 'user',
          text: contentToText(item.content),
          originKind: 'agent_message',
          codex: undefined,
        },
      ];
    default:
      return undefined;
  }
}

/** `user.*` kinds Codex gives what a person typed or attached; other `user.*` kinds (heartbeat, goal) are generated. */
const TYPED_KINDS = new Set(['user.text', 'user.image']);

/** Injected kinds that record an event and stay user steps with their origin. */
const KEPT_KINDS = new Set([
  'multi_agent.subagent_notification',
  'multi_agent.inter_agent_message',
  'multi_agent.inter_agent_completion_message',
  'shell.user_command',
]);

/** Older rollouts lack `content_item_kinds`; Codex's own leading tags mark their injected messages (`core/src/context/contextual_user_message.rs`). */
const KEPT_TAGS = [
  'subagent_notification',
  'user_shell_command',
  'turn_aborted',
];

const CONTEXT_PREFIXES = [
  '<environment_context>',
  '<user_instructions>',
  '# AGENTS.md instructions',
  '<skill>',
  '<codex_internal_context',
  '<goal_context>',
  '<agent_message_board_notification>',
  '<permissions instructions>',
];

/**
 * A `message` item. An assistant message feeds the agent step. A user
 * message is a user step when Codex marks it typed, or an injected event
 * (KEPT_KINDS) with its origin; any other user message, and a developer or
 * system message, is injected context: a system step that keeps its role and
 * `content_item_kinds` (ADR 0004). A generated `user.*` message (a
 * heartbeat) ends the open agent step as a prompt does.
 */
function messageItems(item: Entry): Item[] | undefined {
  const message = contentToText(item.content);
  const role = text(item.role);
  if (role === 'assistant') {
    return [
      {
        kind: 'assistant',
        messageId: text(item.id),
        text: message,
        phase: text(item.phase),
      },
    ];
  }
  const listed = record(
    item.internal_chat_message_metadata_passthrough,
  )?.content_item_kinds;
  const kinds = (Array.isArray(listed) ? listed : []).flatMap((kind) =>
    typeof kind === 'string' && kind !== '' ? [kind] : [],
  );
  const codex: Entry = {
    role,
    ...(kinds.length > 0 ? { content_item_kinds: kinds } : {}),
  };
  if (role === 'developer' || role === 'system') {
    return [{ kind: 'injected', text: message, closes: false, codex }];
  }
  if (role !== 'user') return undefined;
  if (kinds.length > 0) {
    if (kinds.some((kind) => TYPED_KINDS.has(kind))) {
      return [{ kind: 'user', text: message, originKind: undefined, codex }];
    }
    if (kinds.some((kind) => kind.startsWith('user.'))) {
      return [{ kind: 'injected', text: message, closes: true, codex }];
    }
    const kept = kinds.find((kind) => KEPT_KINDS.has(kind));
    return kept !== undefined && kept !== ''
      ? [{ kind: 'user', text: message, originKind: kept, codex }]
      : [{ kind: 'injected', text: message, closes: false, codex }];
  }
  const trimmed = message.trimStart();
  const tag = KEPT_TAGS.find((name) => trimmed.startsWith(`<${name}>`));
  if (tag !== undefined && tag !== '')
    return [{ kind: 'user', text: message, originKind: tag, codex }];
  return CONTEXT_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
    ? [{ kind: 'injected', text: message, closes: false, codex }]
    : [{ kind: 'user', text: message, originKind: undefined, codex }];
}

const FAILED_STATUSES = new Set(['failed', 'declined', 'error']);

function eventItems(payload: Entry, events: Events): Item[] | undefined {
  switch (payload.type) {
    case 'token_count':
      return tokenCount(payload, events);
    case 'task_started':
    case 'task_complete':
      return [{ kind: 'turn-boundary' }];
    case 'turn_aborted':
      return [{ kind: 'turn-aborted', event: payload }];
    case 'item_completed':
      recordCompletedItem(record(payload.item), events);
      return [];
    case 'collab_agent_spawn_end':
      recordSpawn(events, payload.new_thread_id, payload.call_id);
      return [];
    case 'exec_command_end':
      if ((finite(payload.exit_code) ?? 0) !== 0) {
        recordFailure(events, payload.call_id);
      }
      recordDuration(events, payload.call_id, payload.duration);
      return [];
    case 'patch_apply_end':
      if (payload.success === false) recordFailure(events, payload.call_id);
      return [];
    default:
      return undefined;
  }
}

/** A completed item fails its call when its status, exit code or success says so; a `spawn_agent` item names the threads it started. */
function recordCompletedItem(item: Entry | undefined, events: Events): void {
  const callId = text(item?.id);
  if (!item || callId === undefined) return;
  const status = text(item.status);
  const exitCode = finite(item.exit_code);
  if (
    (status !== undefined && FAILED_STATUSES.has(status)) ||
    (exitCode !== undefined && exitCode !== 0) ||
    item.success === false
  ) {
    events.failedCallIds.add(callId);
  }
  if (item.type === 'CollabAgentToolCall' && item.tool === 'spawn_agent') {
    const receivers = item.receiver_thread_ids;
    for (const threadId of Array.isArray(receivers) ? receivers : []) {
      recordSpawn(events, threadId, callId);
    }
  }
}

/** A `token_count` gives its last usage once per new total, and not after a `token_usage_record` already metered the response. */
function tokenCount(payload: Entry, events: Events): Item[] {
  const info = record(payload.info);
  const total = tokenUsage(info?.total_token_usage);
  if (!info || !total) return [];
  const totalKey = JSON.stringify(total);
  const isRepeat = totalKey === events.lastTokenCountTotal;
  const supersededByRecord = events.usageRecordPending;
  events.lastTokenCountTotal = totalKey;
  events.usageRecordPending = false;
  const last = tokenUsage(info.last_token_usage);
  if (
    isRepeat ||
    supersededByRecord ||
    !last ||
    (last.inputTokens === 0 && last.outputTokens === 0)
  ) {
    return [];
  }
  return [{ kind: 'usage', usage: last, responseId: undefined }];
}

function recordSpawn(events: Events, threadId: unknown, callId: unknown) {
  const thread = text(threadId);
  const call = text(callId);
  if (thread !== undefined && call !== undefined) {
    events.spawnCallIds.set(thread, call);
  }
}

function recordFailure(events: Events, callId: unknown) {
  const call = text(callId);
  if (call !== undefined) events.failedCallIds.add(call);
}

/** Codex serialises a Rust `Duration` as `{ secs, nanos }`. */
function recordDuration(events: Events, callId: unknown, duration: unknown) {
  const call = text(callId);
  const secs = finite(record(duration)?.secs);
  if (call === undefined || secs === undefined || secs < 0) return;
  const nanos = finite(record(duration)?.nanos) ?? 0;
  events.durationMsByCallId.set(call, Math.round(secs * 1000 + nanos / 1e6));
}

/** Older multi-agent rollouts name a spawned thread only in the `spawn_agent` call's output. */
function recordSpawnFromOutput(item: Item, events: Events): void {
  if (item.kind === 'tool-call' && item.call.function_name === 'spawn_agent') {
    events.spawnAgentCallIds.add(item.call.tool_call_id);
  }
  if (
    item.kind !== 'tool-output' ||
    !events.spawnAgentCallIds.has(item.callId)
  ) {
    return;
  }
  const agentId = /"agent_id"\s*:\s*"([^"]+)"/.exec(item.content)?.[1];
  if (agentId !== undefined && !events.spawnCallIds.has(agentId)) {
    events.spawnCallIds.set(agentId, item.callId);
  }
}

function tokenUsage(value: unknown): TokenUsage | undefined {
  const usage = record(value);
  const inputTokens = finite(usage?.input_tokens);
  const outputTokens = finite(usage?.output_tokens);
  if (!usage || inputTokens === undefined || outputTokens === undefined) {
    return undefined;
  }
  return new TokenUsage({
    inputTokens,
    cachedInputTokens: finite(usage.cached_input_tokens) ?? 0,
    cacheWriteInputTokens: finite(usage.cache_write_input_tokens) ?? 0,
    outputTokens,
    reasoningOutputTokens: finite(usage.reasoning_output_tokens) ?? 0,
    totalTokens: finite(usage.total_tokens) ?? inputTokens + outputTokens,
  });
}

const IMAGE_PLACEHOLDER = '[image omitted]';

/** A message's `content` or a tool output, a string or content items, as text with media named by a placeholder. */
function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((part) => {
      const item = record(part);
      switch (item?.type) {
        case 'input_text':
        case 'output_text':
        case 'text':
        case 'reasoning_text':
        case 'summary_text':
          return [plain(item.text) ?? ''];
        case 'input_image':
        case 'image':
          return [IMAGE_PLACEHOLDER];
        case 'input_audio':
          return ['[audio omitted]'];
        default:
          return [];
      }
    })
    .join('\n');
}

function toolCall(
  item: Entry,
  callId: string | undefined,
  call: { name?: string; arguments: Entry; codex?: Entry },
): Item[] {
  const name = call.name ?? text(item.name);
  if (callId === undefined || callId === '' || name === undefined) return [];
  return [
    {
      kind: 'tool-call',
      call: {
        tool_call_id: callId,
        function_name: name,
        arguments: call.arguments,
      },
      codex: call.codex ?? {},
    },
  ];
}

function toolOutput(callId: string | undefined, content: string): Item[] {
  return callId !== undefined && callId !== ''
    ? [{ kind: 'tool-output', callId, content }]
    : [];
}

/** The Responses API sends arguments as a JSON string; ATIF wants an object. */
function parseArguments(value: unknown): Entry {
  if (typeof value !== 'string') return record(value) ?? {};
  try {
    return record(JSON.parse(value)) ?? { raw_arguments: value };
  } catch {
    return { raw_arguments: value };
  }
}

function describeTools(tools: unknown): string {
  return (Array.isArray(tools) ? tools : [])
    .map((tool) => plain(record(tool)?.name) ?? plain(record(tool)?.type) ?? '')
    .filter((name) => name.length > 0)
    .join('\n');
}

/**
 * The newest file is the live history. Its `history_base` chain cuts each
 * ancestor at that exclusive ordinal; a file off the chain was replaced in
 * full (cutoff 0). Returns rollout id → cutoff.
 */
function revertCutoffs(files: RolloutFile[]): Map<string, number> {
  const cutoffs = new Map<string, number>();
  const head = files.at(-1);
  if (!head) return cutoffs;
  const byRolloutId = new Map(files.map((file) => [file.rolloutId, file]));
  const live = new Set([head.rolloutId]);
  for (let current = head; ;) {
    const newline = current.text.indexOf('\n');
    const base = parseSessionMetaLine(
      newline >= 0 ? current.text.slice(0, newline) : current.text,
    )?.historyBase;
    if (!base || live.has(base.rolloutId)) break;
    const parent = byRolloutId.get(base.rolloutId);
    if (!parent) break;
    live.add(base.rolloutId);
    cutoffs.set(base.rolloutId, base.endOrdinalExclusive);
    current = parent;
  }
  for (const file of files) {
    if (!live.has(file.rolloutId)) cutoffs.set(file.rolloutId, 0);
  }
  return cutoffs;
}

interface Accumulator {
  step: AgentStep;
  codex: Entry;
  texts: string[];
  reasoning: string[];
  encryptedReasoning: boolean;
  toolCalls: ToolCall[];
  messageIds: string[];
  phases: string[];
  sawToolOutput: boolean;
}

interface Builder {
  steps: Step[];
  open: Accumulator | undefined;
  stepsByCallId: Map<string, Step>;
  callTimestamps: Map<string, string>;
  events: Events;
  model: string | undefined;
  effort: string | undefined;
}

/**
 * One agent step per model response, with each tool result on the step that
 * issued the call. A turn context, a turn boundary and a prompt end the open
 * step; a tool output ends it for the next model output; a usage line
 * meters it and ends it. A step's time and flags are those of its first line;
 * a tool call keeps its own line's time in `extra.codex.timestamp`, since ATIF
 * gives a call no time.
 */
function buildSteps(items: Positioned[], events: Events): Step[] {
  const builder: Builder = {
    steps: [],
    open: undefined,
    stepsByCallId: new Map(),
    callTimestamps: new Map(),
    events,
    model: undefined,
    effort: undefined,
  };
  for (const item of items) addItem(builder, item);
  closeStep(builder);
  for (const [index, step] of builder.steps.entries()) {
    step.step_id = index + 1;
  }
  return builder.steps;
}

function addItem(builder: Builder, item: Positioned): void {
  switch (item.kind) {
    case 'turn-context':
      closeStep(builder);
      builder.model = item.model ?? builder.model;
      builder.effort = item.effort ?? builder.effort;
      return;
    case 'turn-boundary':
      closeStep(builder);
      return;
    case 'turn-aborted':
      closeStep(builder);
      builder.steps.push(systemStep(item, '', { event_msg: item.event }));
      return;
    case 'injected':
      if (item.closes) closeStep(builder);
      builder.steps.push(systemStep(item, item.text, item.codex));
      return;
    case 'user':
    case 'compaction':
      closeStep(builder);
      builder.steps.push(userStep(item));
      return;
    case 'assistant':
    case 'reasoning':
    case 'tool-call': {
      const accumulator = openStep(builder, item);
      addModelOutput(accumulator, item);
      if (item.kind === 'tool-call') {
        builder.stepsByCallId.set(item.call.tool_call_id, accumulator.step);
        if (item.timestamp !== undefined && item.timestamp !== '') {
          builder.callTimestamps.set(item.call.tool_call_id, item.timestamp);
        }
      }
      return;
    }
    case 'tool-output':
      attachToolOutput(builder, item);
      return;
    case 'usage':
      if (item.copied) return;
      (builder.open ?? openStep(builder, item)).step.metrics =
        item.usage.metrics(item.responseId);
      closeStep(builder);
      return;
  }
}

function openStep(builder: Builder, position: Position): Accumulator {
  if (builder.open?.sawToolOutput) closeStep(builder);
  if (builder.open) return builder.open;
  const step: AgentStep = {
    step_id: 0,
    ...(position.timestamp !== undefined && position.timestamp !== ''
      ? { timestamp: position.timestamp }
      : {}),
    source: 'agent',
    ...(builder.model !== undefined && builder.model !== ''
      ? { model_name: builder.model }
      : {}),
    ...(builder.effort !== undefined && builder.effort !== ''
      ? { reasoning_effort: builder.effort }
      : {}),
    message: '',
    ...(position.copied ? { is_copied_context: true } : {}),
  };
  builder.open = {
    step,
    codex: position.reverted ? { reverted: true } : {},
    texts: [],
    reasoning: [],
    encryptedReasoning: false,
    toolCalls: [],
    messageIds: [],
    phases: [],
    sawToolOutput: false,
  };
  builder.steps.push(step);
  return builder.open;
}

function addModelOutput(
  accumulator: Accumulator,
  item: Extract<Positioned, { kind: 'assistant' | 'reasoning' | 'tool-call' }>,
): void {
  switch (item.kind) {
    case 'assistant':
      accumulator.texts.push(item.text);
      addUnique(accumulator.messageIds, item.messageId);
      addUnique(accumulator.phases, item.phase);
      return;
    case 'reasoning':
      accumulator.reasoning.push(item.summary, item.content);
      accumulator.encryptedReasoning ||= item.encrypted;
      return;
    case 'tool-call':
      accumulator.toolCalls.push({
        ...item.call,
        ...codexExtra({
          ...item.codex,
          ...(item.timestamp === undefined
            ? {}
            : { timestamp: item.timestamp }),
        }),
      });
      return;
  }
}

function closeStep(builder: Builder): void {
  const accumulator = builder.open;
  if (!accumulator) return;
  builder.open = undefined;
  const { step } = accumulator;
  step.message = joinNonEmpty(accumulator.texts);
  const reasoning = joinNonEmpty(accumulator.reasoning);
  if (reasoning) step.reasoning_content = reasoning;
  if (accumulator.toolCalls.length > 0) step.tool_calls = accumulator.toolCalls;
  if (!step.is_copied_context) step.llm_call_count = 1;
  const usageOnly =
    accumulator.texts.length === 0 &&
    accumulator.reasoning.length === 0 &&
    accumulator.toolCalls.length === 0;
  const codex: Entry = {
    ...accumulator.codex,
    ...(accumulator.messageIds.length > 0
      ? { message_ids: accumulator.messageIds }
      : {}),
    ...(accumulator.phases.length > 0 ? { phases: accumulator.phases } : {}),
    ...(accumulator.encryptedReasoning ? { encrypted_reasoning: true } : {}),
    ...(usageOnly ? { usage_only: true } : {}),
  };
  const { extra } = codexExtra(codex);
  if (extra) step.extra = extra;
}

function userStep(
  item: Extract<Positioned, { kind: 'user' | 'compaction' }>,
): Step {
  const codex: Entry = {
    ...(item.kind === 'user' ? item.codex : {}),
    ...(item.kind === 'user' &&
    item.originKind !== undefined &&
    item.originKind !== ''
      ? { origin_kind: item.originKind }
      : {}),
    ...(item.kind === 'compaction' ? { is_compact_summary: true } : {}),
    ...(item.reverted ? { reverted: true } : {}),
  };
  return {
    step_id: 0,
    ...(item.timestamp !== undefined && item.timestamp !== ''
      ? { timestamp: item.timestamp }
      : {}),
    source: 'user',
    message: item.kind === 'user' ? item.text : item.summary,
    ...(item.copied ? { is_copied_context: true } : {}),
    ...codexExtra(codex),
  };
}

function systemStep(position: Position, message: string, codex: Entry): Step {
  return {
    step_id: 0,
    ...(position.timestamp !== undefined && position.timestamp !== ''
      ? { timestamp: position.timestamp }
      : {}),
    source: 'system',
    message,
    ...(position.copied ? { is_copied_context: true } : {}),
    ...codexExtra({
      ...codex,
      ...(position.reverted ? { reverted: true } : {}),
    }),
  };
}

/** What only Codex records, under its own key of an ATIF `extra` (ADR 0013); no `extra` when there is nothing. */
function codexExtra(codex: Entry): { extra?: Extra } {
  return Object.keys(codex).length > 0 ? { extra: { codex } } : {};
}

function malformedLines({ malformed }: ThreadFacts): Entry {
  return malformed > 0 ? { malformed_line_count: malformed } : {};
}

/**
 * A tool output on the step that issued its call, an error when an event
 * failed the call or its header reports a non-zero exit, timed by its exec
 * event or by its call's time, and stamped with its own line's time. An output
 * with no call is a system step: ATIF lets `source_call_id` name only a call of
 * its own step.
 */
function attachToolOutput(
  builder: Builder,
  item: Extract<Positioned, { kind: 'tool-output' }>,
): void {
  const durationMs =
    builder.events.durationMsByCallId.get(item.callId) ??
    elapsedMs(builder.callTimestamps.get(item.callId), item.timestamp);
  const codex: Entry = {
    is_error:
      builder.events.failedCallIds.has(item.callId) ||
      outputLooksFailed(item.content),
    ...(durationMs === undefined ? {} : { duration_ms: durationMs }),
    ...(item.timestamp !== undefined && item.timestamp !== ''
      ? { timestamp: item.timestamp }
      : {}),
  };
  const step = builder.stepsByCallId.get(item.callId);
  if (step) {
    step.observation ??= { results: [] };
    step.observation.results.push({
      source_call_id: item.callId,
      content: item.content,
      extra: { codex },
    });
    if (builder.open?.step === step) builder.open.sawToolOutput = true;
    return;
  }
  builder.steps.push({
    ...systemStep(item, '', {}),
    observation: {
      results: [
        {
          content: item.content,
          extra: { codex: { ...codex, orphan_tool_call_id: item.callId } },
        },
      ],
    },
  });
}

/** Exec tools put the exit code in a short header before the output; older `shell` outputs are `{"metadata":{"exit_code":…}}` JSON. */
function outputLooksFailed(content: string): boolean {
  const header = content.slice(0, 512);
  for (const pattern of [
    /^Process exited with code (-?\d+)$/m,
    /^Exit code: (-?\d+)$/m,
  ]) {
    const code = pattern.exec(header)?.[1];
    if (code !== undefined) return Number(code) !== 0;
  }
  if (!content.startsWith('{')) return false;
  try {
    const exitCode = finite(
      record(record(JSON.parse(content))?.metadata)?.exit_code,
    );
    return exitCode !== undefined && exitCode !== 0;
  } catch {
    return false;
  }
}

function elapsedMs(
  from: string | undefined,
  to: string | undefined,
): number | undefined {
  if (from === undefined || from === '' || to === undefined || to === '')
    return undefined;
  const elapsed = Date.parse(to) - Date.parse(from);
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : undefined;
}

interface Tokens {
  prompt: number;
  completion: number;
  cached: number;
  cacheCreation: number;
}

function sumTokens(steps: readonly Step[]): Tokens {
  const totals: Tokens = {
    prompt: 0,
    completion: 0,
    cached: 0,
    cacheCreation: 0,
  };
  for (const step of steps) {
    if (step.source !== 'agent' || !step.metrics) continue;
    totals.prompt += step.metrics.prompt_tokens ?? 0;
    totals.completion += step.metrics.completion_tokens ?? 0;
    totals.cached += step.metrics.cached_tokens ?? 0;
    const creation = record(
      step.metrics.extra?.codex,
    )?.cache_creation_input_tokens;
    totals.cacheCreation += typeof creation === 'number' ? creation : 0;
  }
  return totals;
}

function sum(totals: Tokens[], key: keyof Tokens): number {
  return totals.reduce((total, each) => total + each[key], 0);
}

/** The steps of one thread, as its leaf trajectory holds them. */
class LeafSteps {
  readonly #steps: Step[];

  constructor(steps: Step[]) {
    this.#steps = steps;
  }

  /** The model most agent steps name, the first seen on a tie; undefined when no agent step names one. */
  model(): string | undefined {
    const counts = new Map<string, number>();
    for (const step of this.#steps) {
      if (
        step.source === 'agent' &&
        step.model_name !== undefined &&
        step.model_name !== null &&
        step.model_name !== ''
      ) {
        counts.set(step.model_name, (counts.get(step.model_name) ?? 0) + 1);
      }
    }
    const top = [...counts].toSorted((a, b) => b[1] - a[1]).at(0);
    return top?.[0];
  }

  metrics(): FinalMetrics {
    const totals = sumTokens(this.#steps);
    return {
      total_prompt_tokens: totals.prompt,
      total_completion_tokens: totals.completion,
      total_cached_tokens: totals.cached,
      total_steps: this.#steps.length,
      extra: { codex: { total_cache_creation_tokens: totals.cacheCreation } },
    };
  }
}

function subagentTrajectory(
  threadId: string,
  trajectory: Trajectory,
  facts: ThreadFacts,
): Trajectory {
  const { meta } = facts;
  return {
    ...trajectory,
    extra: {
      codex: {
        ...malformedLines(facts),
        agent_id: threadId,
        agent_nickname: meta?.agentNickname ?? null,
        agent_role: meta?.agentRole ?? null,
        agent_path: meta?.agentPath ?? null,
        parent_thread_id: meta?.parentThreadId ?? null,
        spawn_depth: meta?.spawnDepth ?? null,
        source: meta?.source ?? null,
      },
    },
  };
}

/** Each embedded subagent is referenced from the result of the call that spawned it, in whichever trajectory issued that call. */
function linkSubagents(
  root: ThreadRead,
  rootTrajectory: Trajectory,
  embedded: { threadId: string; read: ThreadRead; trajectory: Trajectory }[],
  sessionId: string,
): void {
  const spawnCallIds = new Map(
    [root, ...embedded.map((sub) => sub.read)].flatMap((read) => [
      ...read.spawnCallIds,
    ]),
  );
  const steps = [
    rootTrajectory,
    ...embedded.map((sub) => sub.trajectory),
  ].flatMap((trajectory) => trajectory.steps);
  for (const { threadId, read, trajectory } of embedded) {
    const callId = spawnCallIds.get(threadId);
    if (callId === undefined) continue;
    const step = steps.find(
      (candidate) =>
        candidate.source === 'agent' &&
        candidate.tool_calls?.some((call) => call.tool_call_id === callId),
    );
    if (!step) continue;
    step.observation ??= { results: [] };
    let result: ObservationResult | undefined = step.observation.results.find(
      (candidate) => candidate.source_call_id === callId,
    );
    if (!result) {
      result = { source_call_id: callId };
      step.observation.results.push(result);
    }
    result.subagent_trajectory_ref = [
      ...(result.subagent_trajectory_ref ?? []),
      {
        trajectory_id: trajectory.trajectory_id,
        session_id: sessionId,
        extra: {
          codex: {
            agent_nickname: read.meta?.agentNickname ?? null,
            agent_role: read.meta?.agentRole ?? null,
          },
        },
      },
    ];
  }
}

/** The first typed prompt that is not inherited history and not a compaction summary. */
function firstPrompt(steps: readonly Step[]): string | undefined {
  const step = steps.find((candidate) => {
    const codex = record(candidate.extra?.codex);
    return (
      candidate.source === 'user' &&
      !candidate.is_copied_context &&
      codex?.origin_kind === undefined &&
      codex?.is_compact_summary !== true
    );
  });
  return typeof step?.message === 'string' ? step.message : undefined;
}

/** A prompt's first non-blank line, cut to 200 characters, as a title for an agent that names no session. */
function titleFromPrompt(prompt: string | undefined): string | null {
  const line = prompt
    ?.split('\n')
    .map((each) => each.trim())
    .find((each) => each.length > 0);
  if (line === undefined) return null;
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

function addUnique(values: string[], value: string | undefined): void {
  if (value !== undefined && !values.includes(value)) values.push(value);
}

function joinNonEmpty(parts: string[]): string {
  return parts.filter((part) => part.length > 0).join('\n\n');
}

function definedOnly(values: Record<string, string | undefined>): Entry {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  );
}

/** A string value, empty included. */
function plain(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** A non-empty string value. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function record(value: unknown): Entry | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Entry {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
