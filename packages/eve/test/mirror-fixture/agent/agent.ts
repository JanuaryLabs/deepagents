import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { defineAgent } from 'eve';

/** A user message holding "slow" gets 40 text deltas 100 ms apart, so a test can stop a mirror mid-turn. */
const model = new MockLanguageModelV4({
  provider: 'test',
  modelId: 'test-mock',
  doStream: async ({ prompt }) => {
    const last = prompt.at(-1);
    const slow =
      last?.role === 'user' &&
      last.content.some(
        (part) => part.type === 'text' && part.text.includes('slow'),
      );
    const deltas = Array.from(
      { length: slow ? 40 : 1 },
      (_, index): LanguageModelV4StreamPart => ({
        type: 'text-delta',
        id: 'text-1',
        delta: `word ${index} `,
      }),
    );
    return {
      stream: simulateReadableStream<LanguageModelV4StreamPart>({
        chunkDelayInMs: slow ? 100 : 0,
        chunks: [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 'text-1' },
          ...deltas,
          { type: 'text-end', id: 'text-1' },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: undefined },
            usage: {
              inputTokens: {
                total: 10,
                noCache: 10,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 5, text: 5, reasoning: 0 },
            },
          },
        ],
      }),
    };
  },
});

export default defineAgent({
  model,
  modelContextWindowTokens: 64_000,
  experimental: { workflow: { world: '#world', retention: 'default' } },
});
