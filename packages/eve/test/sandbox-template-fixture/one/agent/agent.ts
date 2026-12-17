// Copied unchanged from sandbox-fixture/agent/agent.ts (strike 2): eve refuses a root
// agent/sandbox.ts beside an agent/sandbox/ folder, so this overlay cannot layer on
// sandbox-fixture. Mirror every fix in both files.
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { MockLanguageModelV4 } from 'ai/test';
import { defineAgent } from 'eve';

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

/** A user message is a command for eve's `bash` tool; the reply is the tool's output. */
const model = new MockLanguageModelV4({
  provider: 'test',
  modelId: 'test-mock',
  doStream: async ({ prompt }) => {
    const last = prompt.at(-1);
    const parts: LanguageModelV4StreamPart[] =
      last?.role === 'tool'
        ? [
            { type: 'text-start', id: 'text-1' },
            {
              type: 'text-delta',
              id: 'text-1',
              delta: JSON.stringify(
                last.content.flatMap((part) =>
                  part.type === 'tool-result' ? [part.output] : [],
                ),
              ),
            },
            { type: 'text-end', id: 'text-1' },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: undefined },
              usage,
            },
          ]
        : [
            {
              type: 'tool-call',
              toolCallId: `call-${prompt.length}`,
              toolName: 'bash',
              input: JSON.stringify({
                command: (last?.role === 'user' ? last.content : [])
                  .flatMap((part) => (part.type === 'text' ? [part.text] : []))
                  .join(''),
              }),
            },
            {
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: undefined },
              usage,
            },
          ];
    return {
      stream: ReadableStream.from<LanguageModelV4StreamPart>([
        { type: 'stream-start', warnings: [] },
        ...parts,
      ]),
    };
  },
});

export default defineAgent({
  model,
  modelContextWindowTokens: 64_000,
  experimental: { workflow: { world: '#world', retention: 'default' } },
});
