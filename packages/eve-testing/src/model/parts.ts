import type {
  LanguageModelV4StreamPart,
  LanguageModelV4ToolCall,
} from '@ai-sdk/provider';

/**
 * A stream part as an answer writes it. `scriptedModel` opens the stream
 * with `stream-start` and stamps each tool call's id, so an answer holds
 * neither.
 */
export type ScriptedPart =
  | Exclude<LanguageModelV4StreamPart, { type: 'tool-call' | 'stream-start' }>
  | Omit<LanguageModelV4ToolCall, 'toolCallId'>;

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

/** One step that replies text: one delta, or one per entry of a list. */
export function text(deltas: string | readonly string[]): ScriptedPart[] {
  return [
    { type: 'text-start', id: 'text-1' },
    ...(typeof deltas === 'string' ? [deltas] : deltas).map(
      (delta): ScriptedPart => ({ type: 'text-delta', id: 'text-1', delta }),
    ),
    { type: 'text-end', id: 'text-1' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: undefined },
      usage,
    },
  ];
}

/** One step that calls a tool with `input`, encoded as JSON. */
export function toolCall(toolName: string, input: unknown): ScriptedPart[] {
  return [
    { type: 'tool-call', toolName, input: JSON.stringify(input) },
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls', raw: undefined },
      usage,
    },
  ];
}
