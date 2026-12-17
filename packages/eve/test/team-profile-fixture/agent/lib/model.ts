import type {
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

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

function texts(prompt: LanguageModelV4Prompt): string[] {
  return prompt.flatMap((message) =>
    message.role === 'user'
      ? [
          message.content
            .flatMap((part) => (part.type === 'text' ? [part.text] : []))
            .join(''),
        ]
      : [],
  );
}

/** A NEW_TASK envelope carries its task after `Payload:`. */
function task(text: string): string {
  const payload = text.indexOf('Payload:\n');
  return payload === -1 ? text : text.slice(payload + 'Payload:\n'.length);
}

/**
 * A scripted model that names itself, by the turn's input: `whoami` replies
 * the model's id, the profile instructions (`<role>` system messages) and the
 * tools it was offered, with `spawn_agent`'s description; `CMD <tool> <json>`
 * calls the tool and then replies `RESULT <output>`; `inbox` replies the mail
 * envelopes handed to this turn, joined by `|`.
 */
export function scripted(modelId: string) {
  return new MockLanguageModelV4({
    provider: 'test',
    modelId,
    doStream: async ({ prompt, tools = [] }) => {
      const last = prompt.at(-1);
      const input = task(texts(prompt).at(-1) ?? '');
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
      } else if (input === 'whoami') {
        parts = reply(
          JSON.stringify({
            model: modelId,
            instructions: prompt.flatMap((message) =>
              message.role === 'system' && message.content.startsWith('<role>')
                ? [message.content]
                : [],
            ),
            tools: tools.map((offered) => offered.name).sort(),
            spawn: tools.flatMap((offered) =>
              offered.type === 'function' && offered.name === 'spawn_agent'
                ? [offered.description]
                : [],
            )[0],
          }),
        );
      } else if (input === 'inbox') {
        const turnStart = prompt.findLastIndex(
          (message) => message.role === 'assistant',
        );
        parts = reply(
          texts(prompt.slice(turnStart + 1, -1))
            .filter((text) => text.includes('Message Type:'))
            .join('|') || 'empty',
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
}
