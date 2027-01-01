import { trace } from '@opentelemetry/api';

import type { McpObserver } from '../mcp-observer.ts';

/** Writes the input and the output of each tool call on the MCP SDK's span of that call. */
export const recordToolCalls: McpObserver = (operation) => {
  if (operation.kind !== 'tool') {
    return () => {};
  }
  const span = trace.getActiveSpan();
  if (operation.input !== undefined) {
    span?.setAttribute('gen_ai.tool.call.arguments', toJson(operation.input));
  }
  return (end) => {
    if (end.outcome === 'success' || end.outcome === 'tool_error') {
      span?.setAttribute('gen_ai.tool.call.result', toRecorded(end.result));
    }
  };
};

// One Date anywhere in an object makes OpenTelemetry drop the whole attribute, without a notice.
function toJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function toRecorded(result: unknown): Record<string, unknown> {
  const recorded: Record<string, unknown> = {};
  if (!isRecord(result)) {
    return recorded;
  }
  if (result.structuredContent !== undefined) {
    recorded.value = toJson(result.structuredContent);
  }
  if (Array.isArray(result.content)) {
    recorded.parts = result.content.filter(isRecord).map(toPart);
  }
  return recorded;
}

function toPart(block: Record<string, unknown>): unknown {
  const { type, text, data, mimeType } = block;
  if (type === 'text' && typeof text === 'string') {
    return { type: 'text', content: text };
  }
  if ((type === 'image' || type === 'audio') && typeof data === 'string') {
    return {
      type: 'blob',
      modality: type,
      mime_type: mimeType,
      content: Uint8Array.fromBase64(data),
    };
  }
  return toJson({ ...block, type: '_OTHER', type_original: type });
}
