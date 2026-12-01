import { OpenTelemetry } from '@ai-sdk/otel';
import {
  type AttributeValue,
  type Attributes,
  type Context,
  type Exception,
  type Link,
  type Span,
  type SpanOptions,
  type SpanStatus,
  type TimeInput,
  type Tracer,
  type TracerProvider,
  context as otelContext,
  trace,
} from '@opentelemetry/api';
import {
  ATTR_GEN_AI_AGENT_NAME,
  ATTR_SESSION_ID,
  ATTR_USER_ID,
} from '@opentelemetry/semantic-conventions/incubating';

import type { AgentPluginDefinition } from '../../runtime/agent-runtime.ts';
import type { TurnContext } from '../../turn-context.ts';

const CALL_ID = 'deepagents.call.id';
const HAS_TEXT = 'deepagents.has_text';
const RECORD_INPUTS = 'deepagents.record.inputs';
const RECORD_OUTPUTS = 'deepagents.record.outputs';
const SPAN_STATUS = 'deepagents.span.status';
const SPAN_TYPE = 'deepagents.span.type';
const STOPPED_BY = 'deepagents.stopped_by';

export interface OpenTelemetryPluginOptions {
  /**
   * Where the spans go. The host owns it: its resource, span processors and
   * exporters, and its `forceFlush()`/`shutdown()` at exit. The plugin only
   * calls `getTracer()`.
   */
  readonly tracerProvider: TracerProvider;
  /** Instrumentation scope name of the spans. Default `@deepagents/experimental/zukhruf/opentelemetry`. */
  readonly tracerName?: string;
  /**
   * Prompts, messages, tool inputs/outputs and answers on the spans.
   * `'per-call'` (default) follows the call-level `recordInputs`/`recordOutputs`
   * of the agent's telemetry policy. `'never'` leaves them off these spans
   * whatever the call allows, while other integrations of the same call still
   * receive them: the AI SDK filters events by the call-level flags before any
   * integration sees them and `@ai-sdk/otel` has no record options of its own.
   */
  readonly content?: 'per-call' | 'never';
  /**
   * Error messages and stacks on the spans. `'keep'` (default) records what
   * `@ai-sdk/otel` records; `'omit'` keeps the error status and exception type
   * only, since a provider's or tool's message can echo the values it failed on.
   */
  readonly errorMessages?: 'keep' | 'omit';
}

/**
 * AI SDK OpenTelemetry spans for every Zukhruf turn, sent to the host's
 * tracer provider. Each span carries the agent name, session id, user id,
 * stream id and agent path from the turn, token usage, the call's recording
 * policy, and `deepagents.span.status: 'cancelled'` when the turn was aborted.
 * A text generation's operation span also says how it ended, without content:
 * `deepagents.has_text` (whether the final text is non-blank) and
 * `deepagents.stopped_by` (the AI SDK's `stoppedBy`, when it reports one, such
 * as `'stop-condition'` at a step limit).
 */
export function openTelemetry(
  options: OpenTelemetryPluginOptions,
): AgentPluginDefinition {
  return {
    name: 'opentelemetry',
    create: () => {
      const tracer = options.tracerProvider.getTracer(
        options.tracerName ?? '@deepagents/experimental/zukhruf/opentelemetry',
      );
      return {
        telemetry: (context: TurnContext) =>
          turnTelemetry(tracer, context, options),
      };
    },
  };
}

/** One AI SDK call of a turn: its recording policy, its operation span and its spans still open. */
interface TraceCall {
  readonly recordInputs: boolean;
  readonly recordOutputs: boolean;
  readonly openSpans: Set<Span>;
  operation?: Span;
}

type StartEvent = Parameters<OpenTelemetry['onStart']>[0];
type EndEvent = Parameters<OpenTelemetry['onEnd']>[0];
type AbortEvent = Parameters<OpenTelemetry['onAbort']>[0];

/**
 * `@ai-sdk/otel`'s integration for one turn. Template Method: it records each
 * call's policy when the call starts, says how a text generation ended on its
 * operation span before the base class ends it, and marks the call's open
 * spans cancelled before the base class ends them on abort.
 */
class TurnTelemetry extends OpenTelemetry {
  readonly #calls: Map<string, TraceCall>;

  constructor(
    tracer: Tracer,
    context: TurnContext,
    calls: Map<string, TraceCall>,
  ) {
    super({
      tracer,
      usage: true,
      providerMetadata: true,
      enrichSpan: ({ spanType, callId }) => {
        const call = calls.get(callId);
        return {
          [ATTR_SESSION_ID]: context.conversation.chatId,
          [ATTR_USER_ID]: context.conversation.userId,
          [ATTR_GEN_AI_AGENT_NAME]: context.agentName,
          'deepagents.stream.id': context.streamId,
          'deepagents.agent.path': context.agentPath,
          [CALL_ID]: callId,
          [SPAN_TYPE]: spanType,
          ...(call
            ? {
                [RECORD_INPUTS]: call.recordInputs,
                [RECORD_OUTPUTS]: call.recordOutputs,
              }
            : {}),
        };
      },
    });
    this.#calls = calls;
  }

  override onStart(event: StartEvent) {
    this.#calls.set(event.callId, {
      recordInputs: event.recordInputs !== false,
      recordOutputs: event.recordOutputs !== false,
      openSpans: new Set(),
    });
    super.onStart(event);
  }

  override onEnd(event: EndEvent) {
    if ('finalStep' in event) {
      this.#calls.get(event.callId)?.operation?.setAttributes({
        [HAS_TEXT]: event.text.trim().length > 0,
        ...(event.stoppedBy === undefined
          ? {}
          : { [STOPPED_BY]: event.stoppedBy }),
      });
    }
    super.onEnd(event);
  }

  override onAbort(event: AbortEvent) {
    for (const span of this.#calls.get(event.callId)?.openSpans ?? [])
      span.setAttribute(SPAN_STATUS, 'cancelled');
    super.onAbort(event);
  }
}

function turnTelemetry(
  tracer: Tracer,
  context: TurnContext,
  options: OpenTelemetryPluginOptions,
): OpenTelemetry {
  const calls = new Map<string, TraceCall>();
  const telemetry = new TurnTelemetry(
    new CallTracer(tracer, calls, options.errorMessages ?? 'keep'),
    context,
    calls,
  );
  if ((options.content ?? 'per-call') === 'per-call') return telemetry;
  // Proxy: every event handler sees recordInputs/recordOutputs false, so
  // @ai-sdk/otel leaves out each input and output attribute of the event.
  return new Proxy(telemetry, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (
        typeof value !== 'function' ||
        typeof key !== 'string' ||
        !/^(experimental_)?on[A-Z]/.test(key)
      )
        return value;
      return (event: unknown) =>
        Reflect.apply(value, target, [withoutContent(event)]);
    },
  });
}

function withoutContent(event: unknown): unknown {
  if (typeof event !== 'object' || event === null) return event;
  return Object.assign(Object.create(Object.getPrototypeOf(event)), event, {
    recordInputs: false,
    recordOutputs: false,
  });
}

/** Decorator: tracks each call's open spans and, when asked, omits error messages. */
class CallTracer implements Tracer {
  readonly #tracer: Tracer;
  readonly #calls: Map<string, TraceCall>;
  readonly #errorMessages: 'keep' | 'omit';

  constructor(
    tracer: Tracer,
    calls: Map<string, TraceCall>,
    errorMessages: 'keep' | 'omit',
  ) {
    this.#tracer = tracer;
    this.#calls = calls;
    this.#errorMessages = errorMessages;
  }

  startSpan(name: string, options?: SpanOptions, context?: Context): Span {
    const callId = options?.attributes?.[CALL_ID];
    const call =
      typeof callId === 'string' ? this.#calls.get(callId) : undefined;
    const span = new CallSpan(
      this.#tracer.startSpan(name, options, context),
      call?.openSpans,
      this.#errorMessages,
    );
    call?.openSpans.add(span);
    if (call && options?.attributes?.[SPAN_TYPE] === 'operation')
      call.operation = span;
    return span;
  }

  startActiveSpan<F extends (span: Span) => unknown>(
    name: string,
    fn: F,
  ): ReturnType<F>;
  startActiveSpan<F extends (span: Span) => unknown>(
    name: string,
    options: SpanOptions,
    fn: F,
  ): ReturnType<F>;
  startActiveSpan<F extends (span: Span) => unknown>(
    name: string,
    options: SpanOptions,
    context: Context,
    fn: F,
  ): ReturnType<F>;
  // The overloads give callers ReturnType<F>; the implementation returns what
  // fn returns, typed unknown, so no assertion is needed. The tuple's length
  // tells its three shapes apart.
  startActiveSpan<F extends (span: Span) => unknown>(
    name: string,
    ...rest: [F] | [SpanOptions, F] | [SpanOptions, Context, F]
  ): unknown {
    const [options, parent, fn] =
      rest.length === 1
        ? [undefined, otelContext.active(), rest[0]]
        : rest.length === 2
          ? [rest[0], otelContext.active(), rest[1]]
          : rest;
    const span = this.startSpan(name, options, parent);
    return otelContext.with(trace.setSpan(parent, span), () => fn(span));
  }
}

/** Decorator over one span: leaves its call's open spans when it ends. */
class CallSpan implements Span {
  readonly #span: Span;
  readonly #openSpans: Set<Span> | undefined;
  readonly #errorMessages: 'keep' | 'omit';

  constructor(
    span: Span,
    openSpans: Set<Span> | undefined,
    errorMessages: 'keep' | 'omit',
  ) {
    this.#span = span;
    this.#openSpans = openSpans;
    this.#errorMessages = errorMessages;
  }

  spanContext() {
    return this.#span.spanContext();
  }
  setAttribute(key: string, value: AttributeValue) {
    this.#span.setAttribute(key, value);
    return this;
  }
  setAttributes(attributes: Attributes) {
    this.#span.setAttributes(attributes);
    return this;
  }
  addEvent(
    name: string,
    attributesOrStartTime?: Attributes | TimeInput,
    startTime?: TimeInput,
  ) {
    this.#span.addEvent(name, attributesOrStartTime, startTime);
    return this;
  }
  addLink(link: Link) {
    this.#span.addLink(link);
    return this;
  }
  addLinks(links: Link[]) {
    this.#span.addLinks(links);
    return this;
  }
  setStatus(status: SpanStatus) {
    this.#span.setStatus(
      this.#errorMessages === 'omit' ? { code: status.code } : status,
    );
    return this;
  }
  updateName(name: string) {
    this.#span.updateName(name);
    return this;
  }
  end(endTime?: TimeInput) {
    this.#openSpans?.delete(this);
    this.#span.end(endTime);
  }
  isRecording() {
    return this.#span.isRecording();
  }
  recordException(exception: Exception, time?: TimeInput) {
    this.#span.recordException(
      this.#errorMessages === 'omit'
        ? {
            name:
              typeof exception === 'string'
                ? 'Error'
                : (exception.name ?? 'Error'),
          }
        : exception,
      time,
    );
  }
}
