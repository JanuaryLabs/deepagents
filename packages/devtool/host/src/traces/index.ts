import { type HrTime, SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { ExportResultCode } from '@opentelemetry/core';
import {
  BasicTracerProvider,
  type ReadableSpan,
  SimpleSpanProcessor,
  type SpanExporter,
} from '@opentelemetry/sdk-trace-base';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { FileTelemetryOptions } from '@deepagents/context/telemetry/file';
import type { AgentPluginDefinition } from '@deepagents/experimental/zukhruf';
import { openTelemetry } from '@deepagents/experimental/zukhruf/opentelemetry';

import { FileTraceAdapter } from './file-trace-adapter.ts';
import type { AgentTraceReader } from './file-trace-adapter.ts';

export * from './file-trace-adapter.ts';
export { tracesHttp } from './http.ts';

const SPAN_TYPE = 'deepagents.span.type';

/** A trace file's onWriteError threw or rejected; the traced operation goes on. */
class TraceWriteHandlerWarning extends Error {
  readonly code = 'DEEPAGENTS_DEVTOOL_TRACE_WRITE_HANDLER_FAILED';
  readonly detail: string;

  constructor(failure: unknown, path: string) {
    super(
      `The onWriteError of a trace file failed: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.name = 'TraceWriteHandlerWarning';
    this.detail = `path: ${path}`;
  }
}

export interface FileTelemetryInstance {
  readonly traces: AgentTraceReader;
}

/** AI SDK OpenTelemetry spans persisted in Halo's flat JSONL format. */
export function fileTelemetry(
  options: Pick<FileTelemetryOptions, 'path' | 'onWriteError'>,
): AgentPluginDefinition<FileTelemetryInstance> {
  const path = resolve(options.path);
  return {
    name: `file-telemetry:${pathToFileURL(path).href}`,
    create: (bindings) => {
      const provider = new BasicTracerProvider({
        spanProcessors: [
          new SimpleSpanProcessor(fileExporter(path, options.onWriteError)),
        ],
      });
      return {
        ...openTelemetry({
          tracerProvider: provider,
          tracerName: '@deepagents/devtool/traces',
        }).create(bindings),
        initialize: async () => ({
          traces: new FileTraceAdapter(pathToFileURL(path)),
          work: () =>
            Promise.resolve({
              [Symbol.asyncDispose]: () => provider.shutdown(),
            }),
        }),
      };
    },
  };
}

function fileExporter(
  path: string,
  onWriteError?: FileTelemetryOptions['onWriteError'],
): SpanExporter {
  let ensureDirectory = () => {
    mkdirSync(dirname(path), { recursive: true });
    ensureDirectory = () => {};
  };
  return {
    export(spans, done) {
      try {
        ensureDirectory();
        appendFileSync(
          path,
          `${spans.map((span) => JSON.stringify(flattenSpan(span))).join('\n')}\n`,
        );
        done({ code: ExportResultCode.SUCCESS });
      } catch (error) {
        // Telemetry must never affect the observed operation, so a failing
        // onWriteError is reported, never rethrown.
        const report = (failure: unknown) =>
          process.emitWarning(new TraceWriteHandlerWarning(failure, path));
        try {
          Promise.resolve(onWriteError?.(error)).catch(report);
        } catch (failure) {
          report(failure);
        }
        done({
          code: ExportResultCode.FAILED,
          error: Error.isError(error) ? error : new Error(String(error)),
        });
      }
    },
    shutdown: () => Promise.resolve(),
  };
}

function flattenSpan(span: ReadableSpan) {
  const context = span.spanContext();
  return {
    trace_id: context.traceId,
    span_id: context.spanId,
    parent_span_id: span.parentSpanContext?.spanId ?? '',
    trace_state: context.traceState?.serialize() ?? '',
    name: span.name,
    kind: `SPAN_KIND_${SpanKind[span.kind]}`,
    start_time: timestamp(span.startTime),
    end_time: timestamp(span.endTime),
    status: {
      code: `STATUS_CODE_${SpanStatusCode[span.status.code]}`,
      message: span.status.message ?? '',
    },
    resource: { attributes: span.resource.attributes },
    scope: span.instrumentationScope,
    attributes: haloAttributes(span),
    events: span.events.map((event) => ({
      name: event.name,
      timestamp: timestamp(event.time),
      attributes: event.attributes ?? {},
    })),
  };
}

function haloAttributes(span: ReadableSpan) {
  const attributes = span.attributes;
  const kind = {
    operation: 'AGENT',
    step: 'CHAIN',
    languageModel: 'LLM',
    tool: 'TOOL',
  }[String(attributes[SPAN_TYPE])];
  return { ...attributes, 'openinference.span.kind': kind };
}

function timestamp([seconds, nanoseconds]: HrTime): string {
  return `${new Date(seconds * 1_000).toISOString().slice(0, -5)}.${String(nanoseconds).padStart(9, '0')}Z`;
}
