import { MockLanguageModelV4 } from 'ai/test';
import { defineAgent } from 'eve';

const model = new MockLanguageModelV4({
  provider: 'test',
  modelId: 'test-mock',
  doStream: async () => ({
    stream: ReadableStream.from([
      { type: 'stream-start' as const, warnings: [] },
      { type: 'text-start' as const, id: 'text-1' },
      {
        type: 'text-delta' as const,
        id: 'text-1',
        delta: `reply from port ${process.env.PORT}`,
      },
      { type: 'text-end' as const, id: 'text-1' },
      {
        type: 'finish' as const,
        finishReason: { unified: 'stop' as const, raw: undefined },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 5, text: 5, reasoning: 0 },
        },
      },
    ]),
  }),
});

export default defineAgent({
  model,
  modelContextWindowTokens: 64_000,
  experimental: { workflow: { world: '#world', retention: 'default' } },
});
