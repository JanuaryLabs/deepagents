import { Backoff, type WallClock, delay } from '@zukhruf/async';

import type { TracingExporter } from './processor.ts';
import type {
  FunctionSpanData,
  OpenAISpan,
  OpenAITrace,
  SpanData,
  TraceItem,
  TranscriptionSpanData,
} from './types.ts';

type StringifiedIOSpan = FunctionSpanData | TranscriptionSpanData;
type StringifiedIOSpanType = StringifiedIOSpan['type'];

const STRINGIFIED_IO_TYPES = {
  function: true,
  transcription: true,
} as const satisfies Record<StringifiedIOSpanType, true>;

type WireSpanData =
  | Exclude<SpanData, StringifiedIOSpan>
  | (Omit<StringifiedIOSpan, 'input' | 'output'> & {
      input?: string;
      output?: string;
    });

type WireSpan = Omit<OpenAISpan, 'span_data'> & { span_data: WireSpanData };
type WireTrace = Omit<OpenAITrace, 'metadata'> & {
  metadata?: Record<string, string>;
};
type WireTraceItem = WireTrace | WireSpan;

function hasStringifiedIO(data: SpanData): data is StringifiedIOSpan {
  return data.type in STRINGIFIED_IO_TYPES;
}

function encodeField(value: unknown): string | undefined {
  if (value == null) return undefined;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function encodeMetadata(
  metadata: Record<string, unknown> | undefined,
): Record<string, string> | undefined {
  if (metadata == null) return undefined;
  const encoded: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata)) {
    const result = encodeField(value);
    if (result !== undefined) {
      encoded[key] = result;
    }
  }
  return Object.keys(encoded).length > 0 ? encoded : undefined;
}

function toWireItem(item: TraceItem): WireTraceItem {
  if (item.object === 'trace') {
    const { metadata, ...rest } = item;
    const encoded = encodeMetadata(metadata);
    return encoded != null ? { ...rest, metadata: encoded } : rest;
  }
  const spanData = item.span_data;
  if (!hasStringifiedIO(spanData)) {
    return { ...item, span_data: spanData };
  }
  return {
    ...item,
    span_data: {
      ...spanData,
      input: encodeField(spanData.input),
      output: encodeField(spanData.output),
    },
  };
}

export class OpenAIExportError extends Error {
  readonly status: number;

  constructor(status: number, body: string) {
    super(`OpenAI traces export failed (${status}): ${body}`);
    this.name = 'OpenAIExportError';
    this.status = status;
  }
}

export interface OpenAITracesExporterOptions {
  /** An entry gives `globalThis`; a test gives `createClock()`. */
  clock: WallClock;
  apiKey?: string | (() => string | Promise<string>);
  endpoint?: string;
  baseURL?: string;
  organization?: string;
  project?: string;
  maxRetries?: number;
  /** The first backoff: a positive number, 1000 by default. */
  baseDelayMs?: number;
  /**
   * The cap of the backoff, before its jitter, and of a wait that a reply asks
   * for: a positive, finite number, 10000 by default. With the default 3
   * attempts, both waits end inside the 30 s that `BatchTraceProcessor` gives
   * an export by default.
   */
  maxDelayMs?: number;
}

/** `Backoff` refuses these values too, but its error names its own options. */
function refuseUnusableDelays(baseDelayMs: number, maxDelayMs: number): void {
  if (!(baseDelayMs > 0)) {
    throw new RangeError(
      `baseDelayMs must be a positive number of milliseconds, not ${baseDelayMs}`,
    );
  }
  if (!(maxDelayMs > 0 && Number.isFinite(maxDelayMs))) {
    throw new RangeError(
      `maxDelayMs must be a positive, finite number of milliseconds, not ${maxDelayMs}`,
    );
  }
}

function isRetryable({ status, headers }: Response): boolean {
  if (headers.get('x-should-retry') === 'false') return false;
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

/**
 * The wait that the reply asks for, in milliseconds. A header that is not a
 * wait of 0 or more is skipped.
 */
function requestedWait(headers: Headers, now: number): number | undefined {
  const retryAfter = headers.get('retry-after') ?? '';
  const seconds = Number.parseFloat(retryAfter);
  return [
    Number.parseFloat(headers.get('retry-after-ms') ?? ''),
    // Date.parse reads a negative number as a date: -2099 is the year 2099.
    Number.isNaN(seconds) ? Date.parse(retryAfter) - now : seconds * 1000,
  ].find((wait) => wait >= 0);
}

export class OpenAITracesExporter implements TracingExporter {
  #clock: WallClock;
  #apiKey: string | (() => string | Promise<string>);
  #endpoint: string;
  #organization?: string;
  #project?: string;
  #maxRetries: number;
  #maxDelayMs: number;
  #backoff: Backoff;

  constructor(options: OpenAITracesExporterOptions) {
    this.#clock = options.clock;
    this.#apiKey = options.apiKey ?? process.env.OPENAI_API_KEY ?? '';
    this.#endpoint =
      options.endpoint ??
      `${options.baseURL ?? 'https://api.openai.com'}/v1/traces/ingest`;
    this.#organization = options.organization;
    this.#project = options.project;
    this.#maxRetries = options.maxRetries ?? 3;
    const { baseDelayMs = 1000, maxDelayMs = 10_000 } = options;
    refuseUnusableDelays(baseDelayMs, maxDelayMs);
    this.#maxDelayMs = maxDelayMs;
    this.#backoff = new Backoff({
      initial: Math.min(baseDelayMs, maxDelayMs),
      multiplier: 2,
      max: maxDelayMs,
      jitter: { kind: 'ratio', ratio: 0.1 },
    });
  }

  async export(items: TraceItem[], signal?: AbortSignal): Promise<void> {
    if (items.length === 0) return;
    const apiKey = await this.#resolveApiKey();
    if (!apiKey) {
      throw new Error(
        'OpenAI API key is required. Set OPENAI_API_KEY or pass apiKey option.',
      );
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'OpenAI-Beta': 'traces=v1',
    };
    if (this.#organization !== undefined && this.#organization !== '') {
      headers['OpenAI-Organization'] = this.#organization;
    }
    if (this.#project !== undefined && this.#project !== '') {
      headers['OpenAI-Project'] = this.#project;
    }

    const body = JSON.stringify({ data: items.map(toWireItem) });
    await this.#fetchWithRetry(this.#endpoint, {
      method: 'POST',
      headers,
      body,
      signal,
    });
  }

  async #resolveApiKey(): Promise<string> {
    return typeof this.#apiKey === 'function'
      ? await this.#apiKey()
      : this.#apiKey;
  }

  async #fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
    let lastError: unknown;
    for (let attempt = 0; attempt < this.#maxRetries; attempt++) {
      let requested: number | undefined;
      try {
        const response = await fetch(url, init);
        if (response.ok) return response;
        const retryable = isRetryable(response);
        if (retryable && response.status >= 500) {
          lastError = new Error(`Server error ${response.status}`);
        } else {
          const text = await response
            .text()
            .catch(
              (error: unknown) =>
                `(the error body could not be read: ${Error.isError(error) ? error.message : String(error)})`,
            );
          lastError = new OpenAIExportError(response.status, text);
        }
        if (!retryable) break;
        requested = requestedWait(response.headers, this.#clock.Date.now());
      } catch (error) {
        lastError = error;
      }
      if (attempt < this.#maxRetries - 1) {
        const wait =
          requested === undefined
            ? this.#backoff.duration(attempt)
            : Math.min(requested, this.#maxDelayMs);
        await delay(wait, {
          clock: this.#clock,
          signal: init.signal ?? undefined,
        });
      }
    }
    throw lastError;
  }
}
