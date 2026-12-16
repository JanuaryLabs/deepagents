import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { defineAgent } from 'eve';

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function reply(text: string, chunks = 1): LanguageModelV4StreamPart[] {
  return [
    { type: 'text-start', id: 'text-1' },
    ...Array.from(
      { length: chunks },
      (_, index): LanguageModelV4StreamPart => ({
        type: 'text-delta',
        id: 'text-1',
        delta: `${text} ${index} `,
      }),
    ),
    { type: 'text-end', id: 'text-1' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: undefined },
      usage,
    },
  ];
}

function call(
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
): LanguageModelV4StreamPart[] {
  return [
    {
      type: 'tool-call',
      toolCallId,
      toolName,
      input: JSON.stringify(input),
    },
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls', raw: undefined },
      usage,
    },
  ];
}

/**
 * The scripted scenario, by the last user message: "tool" calls `lookup`,
 * "approve" calls `send` (which asks for approval), "ask" calls
 * `ask_question`, "delegate" calls the `helper` subagent, "slow" streams 40
 * deltas 100 ms apart, anything else (eve's own task notes included) replies
 * at once. A tool result gets a plain reply.
 */
const model = new MockLanguageModelV4({
  provider: 'test',
  modelId: 'test-mock',
  doStream: async ({ prompt }) => {
    const last = prompt.at(-1);
    const text =
      last?.role === 'user'
        ? last.content
            .flatMap((part) => (part.type === 'text' ? [part.text] : []))
            .join('')
        : '';
    const id = `call-${prompt.length}`;
    const slow = text === 'slow';
    const parts =
      last?.role === 'tool'
        ? reply('done')
        : text === 'tool'
          ? call(id, 'lookup', { query: text })
          : text === 'approve'
            ? call(id, 'send', { to: text })
            : text === 'ask'
              ? call(id, 'ask_question', { question: 'Which one?' })
              : text === 'delegate'
                ? call(id, 'helper', { message: 'help me' })
                : reply('word', slow ? 40 : 1);
    return {
      stream: simulateReadableStream<LanguageModelV4StreamPart>({
        chunkDelayInMs: slow ? 100 : 0,
        chunks: [{ type: 'stream-start', warnings: [] }, ...parts],
      }),
    };
  },
});

export default defineAgent({
  model,
  modelContextWindowTokens: 64_000,
  experimental: { workflow: { world: '#world', retention: 'default' } },
});
