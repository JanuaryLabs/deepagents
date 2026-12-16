import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { MockLanguageModelV4 } from 'ai/test';
import { defineAgent } from 'eve';

const model = new MockLanguageModelV4({
  provider: 'test',
  modelId: 'test-mock',
  doStream: async () => ({
    stream: ReadableStream.from<LanguageModelV4StreamPart>([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 'text-1' },
      { type: 'text-delta', id: 'text-1', delta: 'helped' },
      { type: 'text-end', id: 'text-1' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: undefined },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 5, text: 5, reasoning: 0 },
        },
      },
    ]),
  }),
});

export default defineAgent({
  description: 'Helps the parent agent.',
  model,
  modelContextWindowTokens: 64_000,
  experimental: { workflow: { retention: 'default' } },
});
