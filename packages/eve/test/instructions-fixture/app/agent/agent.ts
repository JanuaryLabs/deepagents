import type {
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { defineAgent } from 'eve';
import { appendFile } from 'node:fs/promises';

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function lastText(prompt: LanguageModelV4Prompt): string {
  const last = prompt.at(-1);
  return last?.role === 'user'
    ? last.content
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('')
    : '';
}

/**
 * Appends every prompt it reads to `TEST_PROMPTS_FILE`, one JSON line each.
 * A turn whose input is "ping" calls the `ping` tool first; every other model
 * call answers "ok".
 */
const model = new MockLanguageModelV4({
  provider: 'test',
  modelId: 'test-mock',
  doStream: async ({ prompt }) => {
    await appendFile(
      process.env.TEST_PROMPTS_FILE ?? '',
      `${JSON.stringify(prompt)}\n`,
    );
    const parts: LanguageModelV4StreamPart[] =
      lastText(prompt) === 'ping'
        ? [
            {
              type: 'tool-call',
              toolCallId: `call-${prompt.length}`,
              toolName: 'ping',
              input: '{}',
            },
            {
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: undefined },
              usage,
            },
          ]
        : [
            { type: 'text-start', id: 'text-1' },
            { type: 'text-delta', id: 'text-1', delta: 'ok' },
            { type: 'text-end', id: 'text-1' },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: undefined },
              usage,
            },
          ];
    return {
      stream: simulateReadableStream<LanguageModelV4StreamPart>({
        chunkDelayInMs: 0,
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
