import type {
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { defineAgent } from 'eve';

/*
 * Copy (strike 2) of the scripted model of test/team-fixture/agent/agent.ts:
 * the same `CMD <tool> <json>` then `RESULT <output>` script, without the
 * team's nap, inbox and echo turns. Mirror a fix of the script in both files.
 */

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function reply(text: string): LanguageModelV4StreamPart[] {
  return [
    { type: 'text-start', id: 'text-1' },
    { type: 'text-delta', id: 'text-1', delta: text },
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
  input: unknown,
): LanguageModelV4StreamPart[] {
  return [
    { type: 'tool-call', toolCallId, toolName, input: JSON.stringify(input) },
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls', raw: undefined },
      usage,
    },
  ];
}

function lastUserText(prompt: LanguageModelV4Prompt): string {
  const user = prompt.findLast((message) => message.role === 'user');
  return user === undefined
    ? ''
    : user.content
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('');
}

/** `CMD <tool> <json>` calls the tool, then replies `RESULT <output>`; any other turn replies `ok`. */
const model = new MockLanguageModelV4({
  provider: 'test',
  modelId: 'test-mock',
  doStream: async ({ prompt }) => {
    const last = prompt.at(-1);
    const input = lastUserText(prompt);
    let parts: LanguageModelV4StreamPart[];
    if (last?.role === 'tool') {
      const [result] = last.content;
      parts = reply(
        `RESULT ${JSON.stringify(result?.type === 'tool-result' ? result.output : null)}`,
      );
    } else if (input.startsWith('CMD ')) {
      const [, toolName = '', ...rest] = input.split(' ');
      parts = call(
        `call-${prompt.length}`,
        toolName,
        JSON.parse(rest.join(' ') || '{}'),
      );
    } else {
      parts = reply('ok');
    }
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
