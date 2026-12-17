import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

/**
 * The test's models, copied over `agent/lib/models.ts` before `eve build`.
 * The root answers `Research: <query>` by spawning a planner and `Report` by
 * listing the mail its turn was handed; the planner spawns three researchers,
 * one per angle; each researcher sends its finding to `/root` and answers it
 * to the planner. The researcher stands in for `openai.responses`, so eve
 * offers it OpenAI's hosted `web_search`, and it refuses to run without it.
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
  prompt: LanguageModelV4Prompt,
  toolName: string,
  input: unknown,
): LanguageModelV4StreamPart[] {
  return [
    {
      type: 'tool-call',
      toolCallId: `call-${prompt.length}`,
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

/** The turn's input; a NEW_TASK envelope carries its task after `Payload:`. */
function input(prompt: LanguageModelV4Prompt): string {
  const text = texts(prompt).at(-1) ?? '';
  const payload = text.indexOf('Payload:\n');
  return payload === -1 ? text : text.slice(payload + 'Payload:\n'.length);
}

/** How many tool results this turn has had. */
function results(prompt: LanguageModelV4Prompt): number {
  const turnStart = prompt.findLastIndex((message) => message.role === 'user');
  return prompt.slice(turnStart).filter((message) => message.role === 'tool')
    .length;
}

/** Each mail envelope handed to this turn, as `<sender> <type>: <payload>`, sorted. */
function mail(prompt: LanguageModelV4Prompt): string[] {
  const turnStart = prompt.findLastIndex(
    (message) => message.role === 'assistant',
  );
  return texts(prompt.slice(turnStart + 1, -1))
    .flatMap((text) => [
      ...text.matchAll(
        /Message Type: (?<type>\w+)\nTask name: .+\nSender: (?<sender>.+)\nPayload:\n(?<payload>.+)/g,
      ),
    ])
    .map(
      ({ groups }) =>
        `${groups?.sender} ${groups?.type}: ${groups?.payload ?? ''}`,
    )
    .sort();
}

function root({ prompt }: LanguageModelV4CallOptions) {
  if (prompt.at(-1)?.role === 'tool') {
    return reply('Planning and research are running in the background.');
  }
  const asked = input(prompt);
  const query = /^Research: (?<query>.+)$/.exec(asked)?.groups?.query;
  if (query !== undefined) {
    return call(prompt, 'spawn_agent', {
      agent_type: 'planner',
      task_name: 'plan',
      message: query,
      fork_turns: 'none',
    });
  }
  if (asked === 'Report') return reply(['Report:', ...mail(prompt)].join('\n'));
  throw new Error(`The scripted root has no answer for: ${asked}`);
}

function planner({ prompt }: LanguageModelV4CallOptions) {
  const query = input(prompt);
  const dispatched = results(prompt);
  if (dispatched < 3) {
    const angle = dispatched + 1;
    return call(prompt, 'spawn_agent', {
      agent_type: 'researcher',
      task_name: `source-${angle}`,
      message: `Angle ${angle}: ${query}`,
      fork_turns: 'none',
    });
  }
  return reply(`Dispatched three angles on: ${query}`);
}

function researcher({ prompt, tools = [] }: LanguageModelV4CallOptions) {
  if (!tools.some((offered) => offered.name === 'web_search')) {
    throw new Error('The scripted researcher was offered no web_search');
  }
  const finding = input(prompt).replace(/^Angle/, 'Finding');
  return results(prompt) === 0
    ? call(prompt, 'send_message', { target: '/root', message: finding })
    : reply(finding);
}

function scripted(
  provider: string,
  modelId: string,
  answer: (options: LanguageModelV4CallOptions) => LanguageModelV4StreamPart[],
) {
  return {
    model: new MockLanguageModelV4({
      provider,
      modelId,
      doStream: async (options) => ({
        stream: simulateReadableStream<LanguageModelV4StreamPart>({
          chunkDelayInMs: 0,
          chunks: [{ type: 'stream-start', warnings: [] }, ...answer(options)],
        }),
      }),
    }),
    modelContextWindowTokens: 64_000,
  };
}

export const models = {
  root: scripted('test', 'root-mock', root),
  planner: scripted('test', 'planner-mock', planner),
  researcher: scripted('openai.responses', 'researcher-mock', researcher),
};
