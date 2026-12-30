import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import type { StreamStatus } from '@deepagents/context';
import type { ConversationId } from '@deepagents/sessions';

// @opentelemetry/semantic-conventions deprecates these names: they moved to
// the OpenTelemetry GenAI semantic conventions, which publish no npm package
// yet (#3610).
const ATTR_GEN_AI_AGENT_NAME = 'gen_ai.agent.name';
const ATTR_GEN_AI_INPUT_MESSAGES = 'gen_ai.input.messages';
const ATTR_GEN_AI_OPERATION_NAME = 'gen_ai.operation.name';
const ATTR_GEN_AI_OUTPUT_MESSAGES = 'gen_ai.output.messages';
const ATTR_GEN_AI_REQUEST_MODEL = 'gen_ai.request.model';
const ATTR_GEN_AI_RESPONSE_FINISH_REASONS = 'gen_ai.response.finish_reasons';
const ATTR_GEN_AI_TOOL_CALL_ARGUMENTS = 'gen_ai.tool.call.arguments';
const ATTR_GEN_AI_TOOL_CALL_RESULT = 'gen_ai.tool.call.result';
const ATTR_GEN_AI_TOOL_NAME = 'gen_ai.tool.name';
const ATTR_GEN_AI_USAGE_INPUT_TOKENS = 'gen_ai.usage.input_tokens';
const ATTR_GEN_AI_USAGE_OUTPUT_TOKENS = 'gen_ai.usage.output_tokens';

const ATTR_SESSION_ID = 'session.id';
const ATTR_USER_ID = 'user.id';

const AGENT_PATH = 'deepagents.agent.path';
const RECORD_INPUTS = 'deepagents.record.inputs';
const RECORD_OUTPUTS = 'deepagents.record.outputs';
const SPAN_STATUS = 'deepagents.span.status';
const SPAN_TYPE = 'deepagents.span.type';
const STREAM_ID = 'deepagents.stream.id';
const ERROR = 'STATUS_CODE_ERROR';

export type RecordingState = 'recorded' | 'not-recorded';

export interface AgentTraceSummary {
  id: string;
  chatId: string;
  userId: string;
  streamId: string;
  agentName: string;
  agentPath: string;
  workflowName: string;
  startedAt: string | null;
  endedAt: string | null;
  /** The durable turn's status when the HTTP layer can read it, so a turn can be `queued`. */
  status: StreamStatus;
  stepCount: number;
  finishReason: string | null;
  usage: { inputTokens: number; outputTokens: number };
  recording: { inputs: RecordingState; outputs: RecordingState };
}

export interface AgentTraceSpan {
  id: string;
  traceId: string;
  parentId: string | null;
  startedAt: string;
  endedAt: string | null;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  type: string;
  name: string;
  input?: unknown;
  output?: unknown;
  usage?: unknown;
  error?: unknown;
  data: Record<string, unknown>;
}

export type AgentTrace = AgentTraceSummary & { spans: AgentTraceSpan[] };

export interface AgentTraceReader {
  list(conversation: ConversationId): Promise<AgentTraceSummary[]>;
  get(
    conversation: ConversationId,
    traceId: string,
  ): Promise<AgentTrace | undefined>;
}

type SpanType = 'agent' | 'generation' | 'function';

interface FlatSpan {
  trace_id: string;
  span_id: string;
  parent_span_id: string;
  name: string;
  kind: string;
  start_time: string;
  end_time: string;
  status: { code: string; message: string };
  attributes: Record<string, unknown>;
  events: Array<{ name: string; attributes: Record<string, unknown> }>;
}

export class FileTraceAdapter implements AgentTraceReader {
  readonly #path: string;

  constructor(path: URL) {
    this.#path = fileURLToPath(path);
  }

  async list({ chatId, userId }: ConversationId): Promise<AgentTraceSummary[]> {
    return (await this.#project())
      .filter((trace) => trace.chatId === chatId && trace.userId === userId)
      .sort((left, right) =>
        (right.startedAt ?? '').localeCompare(left.startedAt ?? ''),
      )
      .map((trace) => ({
        id: trace.id,
        chatId: trace.chatId,
        userId: trace.userId,
        streamId: trace.streamId,
        agentName: trace.agentName,
        agentPath: trace.agentPath,
        workflowName: trace.workflowName,
        startedAt: trace.startedAt,
        endedAt: trace.endedAt,
        status: trace.status,
        stepCount: trace.stepCount,
        finishReason: trace.finishReason,
        usage: trace.usage,
        recording: trace.recording,
      }));
  }

  async get(
    { chatId, userId }: ConversationId,
    traceId: string,
  ): Promise<AgentTrace | undefined> {
    return (await this.#project()).find(
      (trace) =>
        trace.id === traceId &&
        trace.chatId === chatId &&
        trace.userId === userId,
    );
  }

  async #project(): Promise<AgentTrace[]> {
    return [
      ...Map.groupBy(await readSpans(this.#path), (span) => span.trace_id),
    ]
      .map(([traceId, spans]) => projectTrace(traceId, spans))
      .filter((trace) => trace !== undefined);
  }
}

function projectTrace(
  traceId: string,
  spans: FlatSpan[],
): AgentTrace | undefined {
  const context = readContext(spans);
  if (!context) return undefined;
  const root = spans.find(
    (span) =>
      span.attributes[SPAN_TYPE] === 'operation' &&
      span.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'invoke_agent',
  );
  const visible = spans
    .flatMap((span) => {
      const type = spanType(span);
      return type ? [{ span, type }] : [];
    })
    .sort((left, right) =>
      left.span.start_time.localeCompare(right.span.start_time),
    );
  const byId = new Map(spans.map((span) => [span.span_id, span]));
  const generationByStep = new Map(
    spans.flatMap((span) =>
      span.attributes[SPAN_TYPE] === 'languageModel' && span.parent_span_id
        ? [[span.parent_span_id, span.span_id]]
        : [],
    ),
  );
  const projected = visible.map(({ span, type }) =>
    projectSpan(span, type, byId, generationByStep, context.agentName),
  );
  return {
    id: traceId,
    ...context,
    workflowName: context.agentName,
    startedAt: root?.start_time ?? spans.at(0)?.start_time ?? null,
    endedAt: root?.end_time ?? null,
    status: root ? spanStatus(root) : 'running',
    stepCount: projected.filter(({ type }) => type === 'generation').length,
    finishReason:
      firstString(root?.attributes[ATTR_GEN_AI_RESPONSE_FINISH_REASONS]) ??
      null,
    usage:
      readUsage(root?.attributes) ?? sumUsage(visible.map(({ span }) => span)),
    recording: {
      inputs: recordingState(
        root?.attributes[RECORD_INPUTS],
        spans.some(({ attributes }) =>
          has(
            attributes,
            ATTR_GEN_AI_INPUT_MESSAGES,
            ATTR_GEN_AI_TOOL_CALL_ARGUMENTS,
          ),
        ),
      ),
      outputs: recordingState(
        root?.attributes[RECORD_OUTPUTS],
        spans.some(({ attributes }) =>
          has(
            attributes,
            ATTR_GEN_AI_OUTPUT_MESSAGES,
            ATTR_GEN_AI_TOOL_CALL_RESULT,
          ),
        ),
      ),
    },
    spans: projected,
  };
}

function projectSpan(
  span: FlatSpan,
  type: SpanType,
  byId: ReadonlyMap<string, FlatSpan>,
  generationByStep: ReadonlyMap<string, string>,
  agentName: string,
): AgentTraceSpan {
  const input = jsonAttribute(
    span.attributes,
    type === 'function'
      ? ATTR_GEN_AI_TOOL_CALL_ARGUMENTS
      : ATTR_GEN_AI_INPUT_MESSAGES,
  );
  const output = jsonAttribute(
    span.attributes,
    type === 'function'
      ? ATTR_GEN_AI_TOOL_CALL_RESULT
      : ATTR_GEN_AI_OUTPUT_MESSAGES,
  );
  const recordedName: unknown =
    span.attributes[
      type === 'generation' ? ATTR_GEN_AI_REQUEST_MODEL : ATTR_GEN_AI_TOOL_NAME
    ] ?? span.name;
  const usage = readUsage(span.attributes);
  const exceptions = span.events
    .filter(({ name }) => name === 'exception')
    .map(({ attributes }) => attributes);
  const error =
    span.status.code === ERROR || exceptions.length
      ? { ...span.status, exceptions }
      : undefined;
  return {
    id: span.span_id,
    traceId: span.trace_id,
    parentId: visibleParent(span, byId, generationByStep),
    startedAt: span.start_time,
    endedAt: span.end_time,
    status: spanStatus(span),
    type,
    name: type === 'agent' ? agentName : String(recordedName),
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    ...(usage === undefined ? {} : { usage }),
    ...(error === undefined ? {} : { error }),
    data: {
      name: span.name,
      kind: span.kind,
      attributes: span.attributes,
      events: span.events,
      status: span.status,
    },
  };
}

function visibleParent(
  span: FlatSpan,
  byId: ReadonlyMap<string, FlatSpan>,
  generationByStep: ReadonlyMap<string, string>,
): string | null {
  if (!span.parent_span_id) return null;
  const parent = byId.get(span.parent_span_id);
  if (!parent) return null;
  if (parent.attributes[SPAN_TYPE] !== 'step') return span.parent_span_id;
  return span.attributes[SPAN_TYPE] === 'tool'
    ? (generationByStep.get(parent.span_id) ?? parent.parent_span_id)
    : parent.parent_span_id || null;
}

function readContext(spans: FlatSpan[]) {
  for (const { attributes } of spans) {
    const chatId = attributes[ATTR_SESSION_ID];
    const userId = attributes[ATTR_USER_ID];
    const streamId = attributes[STREAM_ID];
    const agentName = attributes[ATTR_GEN_AI_AGENT_NAME];
    const agentPath = attributes[AGENT_PATH];
    if (
      typeof chatId === 'string' &&
      typeof userId === 'string' &&
      typeof streamId === 'string' &&
      typeof agentName === 'string' &&
      typeof agentPath === 'string'
    ) {
      return { chatId, userId, streamId, agentName, agentPath };
    }
  }
  return undefined;
}

function spanType(span: FlatSpan): SpanType | undefined {
  switch (span.attributes[SPAN_TYPE]) {
    case 'operation':
      return 'agent';
    case 'languageModel':
      return 'generation';
    case 'tool':
      return 'function';
    default:
      return undefined;
  }
}

function readUsage(attributes: Record<string, unknown> | undefined) {
  const inputTokens = attributes?.[ATTR_GEN_AI_USAGE_INPUT_TOKENS];
  const outputTokens = attributes?.[ATTR_GEN_AI_USAGE_OUTPUT_TOKENS];
  return typeof inputTokens === 'number' && typeof outputTokens === 'number'
    ? { inputTokens, outputTokens }
    : undefined;
}

function sumUsage(spans: FlatSpan[]) {
  return spans.reduce(
    (total, span) => {
      const usage = readUsage(span.attributes);
      return usage
        ? {
            inputTokens: total.inputTokens + usage.inputTokens,
            outputTokens: total.outputTokens + usage.outputTokens,
          }
        : total;
    },
    { inputTokens: 0, outputTokens: 0 },
  );
}

function jsonAttribute(
  attributes: Record<string, unknown>,
  key: string,
): unknown {
  const value = attributes[key];
  if (typeof value !== 'string') return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function has(attributes: Record<string, unknown>, ...keys: string[]) {
  return keys.some((key) => Object.hasOwn(attributes, key));
}

function recordingState(policy: unknown, observed: boolean): RecordingState {
  return policy === true || (policy !== false && observed)
    ? 'recorded'
    : 'not-recorded';
}

function spanStatus(span: FlatSpan): 'completed' | 'failed' | 'cancelled' {
  if (span.attributes[SPAN_STATUS] === 'cancelled') return 'cancelled';
  return span.status.code === ERROR ? 'failed' : 'completed';
}

function firstString(value: unknown): string | undefined {
  return Array.isArray(value) && typeof value[0] === 'string'
    ? value[0]
    : undefined;
}

async function readSpans(path: string): Promise<FlatSpan[]> {
  let contents: string;
  try {
    contents = await readFile(path, 'utf8');
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return [];
    throw error;
  }
  const lines = contents.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.flatMap((line, index) => {
    if (!line.trim()) return [];
    let span: unknown;
    try {
      span = JSON.parse(line);
    } catch (error) {
      if (index === lines.length - 1 && !contents.endsWith('\n')) return [];
      throw error;
    }
    if (!isFlatSpan(span)) {
      throw new TypeError(`Invalid Halo trace record in "${path}"`);
    }
    return [span];
  });
}

/** The record `fileTelemetry()` appends for each span (see `flattenSpan`). */
function isFlatSpan(value: unknown): value is FlatSpan {
  return (
    isRecord(value) &&
    typeof value.trace_id === 'string' &&
    typeof value.span_id === 'string' &&
    typeof value.parent_span_id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.kind === 'string' &&
    typeof value.start_time === 'string' &&
    Number.isFinite(Date.parse(value.start_time)) &&
    typeof value.end_time === 'string' &&
    isRecord(value.status) &&
    typeof value.status.code === 'string' &&
    typeof value.status.message === 'string' &&
    isRecord(value.attributes) &&
    Array.isArray(value.events) &&
    value.events.every(
      (event) =>
        isRecord(event) &&
        typeof event.name === 'string' &&
        isRecord(event.attributes),
    )
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
