import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@zukhruf/shadcn';
import { cn } from 'cn';
import {
  AlertCircleIcon,
  BotIcon,
  BracesIcon,
  ChevronRightIcon,
  FunctionSquareIcon,
  Loader2Icon,
} from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { z } from 'zod';

import {
  StatusBadge,
  conversationName,
  conversationStatusLabel,
  formatTimestamp,
} from '@deepagents/devtool-history';
import type { ZukhrufHistoryItem } from '@deepagents/react-genai';

const recordingStateSchema = z.enum(['recorded', 'not-recorded']);
const spanStatusSchema = z.enum([
  'running',
  'completed',
  'failed',
  'cancelled',
]);

/**
 * A trace as `tracesHttp()` serves it. Its status is the turn's durable status
 * when the turn is known, so it can also be `queued`.
 */
const traceSummarySchema = z.object({
  id: z.string(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled']),
});

/** Every field is kept: the inspector's raw tab shows the span as served. */
const traceSpanSchema = z.looseObject({
  id: z.string(),
  parentId: z.string().nullable(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  status: spanStatusSchema,
  type: z.string(),
  name: z.string(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  usage: z.unknown().optional(),
  error: z.unknown().optional(),
  data: z.record(z.string(), z.unknown()),
});

const traceSchema = traceSummarySchema.extend({
  recording: z.object({
    inputs: recordingStateSchema,
    outputs: recordingStateSchema,
  }),
  spans: z.array(traceSpanSchema),
});

type RecordingState = z.infer<typeof recordingStateSchema>;
type AgentTraceSummary = z.infer<typeof traceSummarySchema>;
type AgentTraceSpan = z.infer<typeof traceSpanSchema>;
type AgentTrace = z.infer<typeof traceSchema>;

export function TracesView({
  conversation,
  href,
  traceId,
  onTraceId,
}: {
  conversation: ZukhrufHistoryItem;
  /** Trace capability base advertised by runtime discovery. */
  href: string;
  traceId?: string;
  onTraceId: (traceId: string, replace: boolean) => void;
}) {
  const [traces, setTraces] = useState<AgentTraceSummary[]>([]);
  const [detail, setDetail] = useState<AgentTrace>();
  const [selectedSpanId, setSelectedSpanId] = useState<string>();
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    const refresh = async () => {
      try {
        const response = await fetch(traceListUrl(href, conversation), {
          signal: controller.signal,
        });
        if (!response.ok)
          throw new Error(`Trace request failed: ${response.status}`);
        const next = z.array(traceSummarySchema).parse(await response.json());
        setTraces(next);
        setError(false);
        setLoading(false);
        if (next.length > 0 && !next.some(({ id }) => id === traceId)) {
          onTraceId(next[0].id, true);
        }
      } catch {
        if (!controller.signal.aborted) {
          setError(true);
          setLoading(false);
        }
      }
    };
    void refresh();
    const interval = window.setInterval(() => void refresh(), 3_000);
    return () => {
      controller.abort();
      window.clearInterval(interval);
    };
  }, [conversation, href, onTraceId, traceId]);

  useEffect(() => {
    if (traceId === undefined || traceId === '') return;
    const controller = new AbortController();
    const refresh = async () => {
      try {
        const response = await fetch(
          traceDetailUrl(href, conversation, traceId),
          { signal: controller.signal },
        );
        if (!response.ok)
          throw new Error(`Trace detail failed: ${response.status}`);
        const next = traceSchema.parse(await response.json());
        setDetail(next);
        setSelectedSpanId((current) =>
          next.spans.some(({ id }) => id === current)
            ? current
            : next.spans[0]?.id,
        );
        setError(false);
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
    };
    void refresh();
    const interval = window.setInterval(() => void refresh(), 3_000);
    return () => {
      controller.abort();
      window.clearInterval(interval);
    };
  }, [conversation, href, traceId]);

  const activeDetail = detail?.id === traceId ? detail : undefined;
  const traceItems = traces.map((trace, index) => ({
    value: trace.id,
    label: `${index === 0 ? 'Latest · ' : ''}${
      trace.startedAt !== null && trace.startedAt !== ''
        ? formatTimestamp(trace.startedAt)
        : 'Starting'
    } · ${formatDuration(trace)} · ${capitalize(trace.status)}`,
  }));
  const selectedSpan = activeDetail?.spans.find(
    ({ id }) => id === selectedSpanId,
  );

  return (
    <div className="grid h-full min-h-0 grid-rows-[auto_auto_minmax(0,1fr)]">
      <div className="flex items-start justify-between gap-6 border-b px-6 py-4">
        <div className="min-w-0">
          <h2 className="truncate text-base font-semibold tracking-tight">
            {conversationName(conversation)}
          </h2>
          <p className="text-muted-foreground mt-1 text-xs">
            Traces · {traces.length} {traces.length === 1 ? 'turn' : 'turns'}
          </p>
        </div>
        <StatusBadge
          status={
            activeDetail?.status ?? conversationStatusLabel(conversation.status)
          }
        />
      </div>
      <div className="flex items-center gap-3 border-b px-6 py-3">
        <label
          htmlFor="trace-selector"
          className="text-muted-foreground text-xs font-medium"
        >
          Trace
        </label>
        <Select
          id="trace-selector"
          items={traceItems}
          value={traceId ?? null}
          disabled={traces.length === 0}
          onValueChange={(id) => {
            if (id !== null) onTraceId(id, false);
          }}
        >
          <SelectTrigger className="max-w-xl min-w-0 flex-1 font-mono text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {traceItems.map((item) => (
                <SelectItem
                  key={item.value}
                  value={item.value}
                  className="font-mono text-xs"
                >
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>
      {loading ? (
        <TraceState icon={<Loader2Icon className="size-4 animate-spin" />}>
          Loading traces
        </TraceState>
      ) : error ? (
        <TraceState
          icon={<AlertCircleIcon className="text-destructive size-4" />}
        >
          Traces unavailable
        </TraceState>
      ) : traces.length === 0 ? (
        <TraceState icon={<BracesIcon className="size-4" />}>
          No traces recorded for this conversation yet
        </TraceState>
      ) : activeDetail && activeDetail.spans.length > 0 ? (
        <div className="grid min-h-0 grid-cols-[minmax(32rem,1fr)_22rem]">
          <Waterfall
            trace={activeDetail}
            selectedSpanId={selectedSpanId}
            onSelectSpan={setSelectedSpanId}
          />
          <SpanInspector
            key={selectedSpan?.id}
            trace={activeDetail}
            span={selectedSpan}
          />
        </div>
      ) : activeDetail ? (
        <TraceState icon={<Loader2Icon className="size-4 animate-spin" />}>
          Trace starting
        </TraceState>
      ) : (
        <TraceState icon={<Loader2Icon className="size-4 animate-spin" />}>
          Loading trace
        </TraceState>
      )}
    </div>
  );
}

function Waterfall({
  trace,
  selectedSpanId,
  onSelectSpan,
}: {
  trace: AgentTrace;
  selectedSpanId?: string;
  onSelectSpan: (id: string) => void;
}) {
  const start = Math.min(
    ...trace.spans.map(({ startedAt }) => Date.parse(startedAt)),
  );
  const end = Math.max(
    start + 1,
    ...trace.spans.map(({ endedAt }) =>
      Date.parse(endedAt ?? trace.startedAt ?? trace.spans[0].startedAt),
    ),
  );
  const total = end - start;
  const depths = useMemo(() => spanDepths(trace.spans), [trace.spans]);

  return (
    <section className="min-h-0 overflow-auto" aria-label="Trace waterfall">
      <div className="min-w-[46rem]">
        <div className="text-muted-foreground bg-background sticky top-0 z-10 grid grid-cols-[16rem_minmax(30rem,1fr)] border-b text-[0.6875rem]">
          <span className="px-4 py-2 font-medium">SPAN</span>
          <div className="relative mr-5 h-8 font-mono">
            {Array.from({ length: 5 }, (_, index) => (
              <span
                key={index}
                className="absolute top-2 -translate-x-1/2"
                style={{ left: `${index * 25}%` }}
              >
                {formatMilliseconds((total * index) / 4)}
              </span>
            ))}
          </div>
        </div>
        {trace.spans.map((span) => {
          const spanStart = Date.parse(span.startedAt);
          const spanEnd =
            span.endedAt !== null && span.endedAt !== ''
              ? Date.parse(span.endedAt)
              : Math.max(spanStart, end);
          const left = ((spanStart - start) / total) * 100;
          const width = Math.max(((spanEnd - spanStart) / total) * 100, 0.8);
          const selected = selectedSpanId === span.id;
          return (
            <button
              key={span.id}
              type="button"
              aria-pressed={selected}
              onClick={() => onSelectSpan(span.id)}
              className={cn(
                'hover:bg-muted/60 grid w-full grid-cols-[16rem_minmax(30rem,1fr)] border-b text-left transition-colors',
                selected && 'bg-muted',
              )}
            >
              <span
                className="flex min-w-0 items-center gap-2 px-4 py-3 text-xs"
                style={{
                  paddingLeft: `${16 + (depths.get(span.id) ?? 0) * 18}px`,
                }}
              >
                {spanIcon(span)}
                <span className="truncate">
                  <span className="text-muted-foreground capitalize">
                    {span.type}
                  </span>{' '}
                  · {span.name}
                </span>
              </span>
              <span className="relative my-3 mr-5 h-4">
                <span
                  className={cn(
                    'bg-foreground/75 absolute top-1 h-2 rounded-sm',
                    span.status === 'running' && 'trace-running',
                    span.status === 'failed' && 'bg-destructive',
                  )}
                  style={{ left: `${left}%`, width: `${width}%` }}
                />
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function SpanInspector({
  trace,
  span,
}: {
  trace: AgentTrace;
  span?: AgentTraceSpan;
}) {
  const [tab, setTab] = useState<'overview' | 'input' | 'output' | 'raw'>(
    'overview',
  );

  if (!span) {
    return (
      <aside className="text-muted-foreground border-l p-5 text-sm">
        Select a span to inspect it.
      </aside>
    );
  }

  return (
    <aside className="bg-background grid min-h-0 grid-rows-[auto_auto_minmax(0,1fr)] border-l">
      <div className="border-b p-5">
        <p className="text-muted-foreground mb-1 text-[0.6875rem] font-semibold tracking-[0.12em] uppercase">
          {span.type}
        </p>
        <h3 className="truncate text-sm font-semibold">{span.name}</h3>
        <p className="text-muted-foreground mt-1 font-mono text-xs">
          {formatSpanDuration(span)}
        </p>
      </div>
      <div className="flex gap-1 border-b px-3 pt-2" role="tablist">
        {(['overview', 'input', 'output', 'raw'] as const).map((value) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={tab === value}
            onClick={() => setTab(value)}
            className={cn(
              'text-muted-foreground border-b-2 border-transparent px-2 py-2 text-xs capitalize',
              tab === value && 'text-foreground border-foreground',
            )}
          >
            {value}
          </button>
        ))}
      </div>
      <div className="min-h-0 overflow-auto p-5 text-xs">
        {tab === 'overview' ? (
          <dl className="grid grid-cols-[5.5rem_1fr] gap-x-3 gap-y-3">
            <dt className="text-muted-foreground">Status</dt>
            <dd className="capitalize">{span.status}</dd>
            <dt className="text-muted-foreground">Started</dt>
            <dd>{formatTimestamp(span.startedAt)}</dd>
            <dt className="text-muted-foreground">Duration</dt>
            <dd>{formatSpanDuration(span)}</dd>
            {span.usage !== undefined ? (
              <>
                <dt className="text-muted-foreground">Usage</dt>
                <dd className="font-mono">{inlineJson(span.usage)}</dd>
              </>
            ) : null}
            {span.error !== undefined ? (
              <>
                <dt className="text-destructive">Error</dt>
                <dd className="text-destructive break-words">
                  {inlineJson(span.error)}
                </dd>
              </>
            ) : null}
          </dl>
        ) : tab === 'raw' ? (
          <JsonValue value={span} />
        ) : (
          <Payload
            state={
              tab === 'input' ? trace.recording.inputs : trace.recording.outputs
            }
            value={tab === 'input' ? span.input : span.output}
            kind={tab}
          />
        )}
      </div>
    </aside>
  );
}

function Payload({
  state,
  value,
  kind,
}: {
  state: RecordingState;
  value: unknown;
  kind: 'input' | 'output';
}) {
  if (state === 'not-recorded') {
    return (
      <p className="text-muted-foreground">{capitalize(kind)} not recorded.</p>
    );
  }
  return value === undefined ? (
    <p className="text-muted-foreground">
      No {kind} was emitted for this span.
    </p>
  ) : (
    <JsonValue value={value} />
  );
}

function JsonValue({ value }: { value: unknown }) {
  return (
    <pre className="font-mono text-[0.6875rem] leading-5 break-words whitespace-pre-wrap">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

function TraceState({
  icon,
  children,
}: {
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="text-muted-foreground flex min-h-0 items-center justify-center gap-2 p-8 text-sm">
      {icon}
      {children}
    </div>
  );
}

function spanIcon(span: AgentTraceSpan) {
  const className = cn(
    'text-muted-foreground size-3.5 shrink-0',
    span.status === 'failed' && 'text-destructive',
  );
  switch (span.type) {
    case 'agent':
      return <BotIcon className={className} aria-hidden="true" />;
    case 'function':
      return <FunctionSquareIcon className={className} aria-hidden="true" />;
    default:
      return <ChevronRightIcon className={className} aria-hidden="true" />;
  }
}

function spanDepths(spans: AgentTraceSpan[]) {
  const byId = new Map(spans.map((span) => [span.id, span]));
  const depths = new Map<string, number>();
  const depth = (span: AgentTraceSpan): number => {
    const known = depths.get(span.id);
    if (known !== undefined) return known;
    const parent =
      span.parentId !== null && span.parentId !== ''
        ? byId.get(span.parentId)
        : undefined;
    const value = parent ? depth(parent) + 1 : 0;
    depths.set(span.id, value);
    return value;
  };
  for (const span of spans) depth(span);
  return depths;
}

function traceListUrl(href: string, conversation: ZukhrufHistoryItem) {
  return `${href}/${encodeURIComponent(conversation.chatId)}`;
}

function traceDetailUrl(
  href: string,
  conversation: ZukhrufHistoryItem,
  traceId: string,
) {
  return `${traceListUrl(href, conversation)}/${encodeURIComponent(traceId)}`;
}

function formatDuration(
  trace: Pick<AgentTraceSummary, 'startedAt' | 'endedAt'>,
) {
  if (trace.startedAt === null || trace.startedAt === '') return '—';
  if (trace.endedAt === null || trace.endedAt === '') return 'Running';
  const start = Date.parse(trace.startedAt);
  const end = Date.parse(trace.endedAt);
  return formatMilliseconds(end - start);
}

function formatSpanDuration(span: AgentTraceSpan) {
  if (span.endedAt === null || span.endedAt === '') return 'Running';
  const end = Date.parse(span.endedAt);
  return formatMilliseconds(end - Date.parse(span.startedAt));
}

function formatMilliseconds(value: number) {
  if (value < 1_000) return `${Math.max(0, Math.round(value))}ms`;
  return `${(value / 1_000).toFixed(value < 10_000 ? 2 : 1)}s`;
}

function capitalize(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function inlineJson(value: unknown) {
  return typeof value === 'string' ? value : JSON.stringify(value);
}
