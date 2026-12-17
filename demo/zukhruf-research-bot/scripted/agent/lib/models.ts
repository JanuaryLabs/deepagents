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
 * one per angle, and reasons over each mail its model calls are handed while
 * it runs; each researcher sends its finding to `/root` and answers it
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

function text(message: LanguageModelV4Prompt[number]): string {
  return message.role === 'user'
    ? message.content
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('')
    : '';
}

/**
 * Whether a user message is queue-only mail the team handed the turn: one or
 * more envelopes of a type that never starts a turn. A NEW_TASK envelope is a
 * child's turn input.
 */
function isMail(message: LanguageModelV4Prompt[number]): boolean {
  return (
    message.role === 'user' &&
    /^Message Type: (?:MESSAGE|FINAL_ANSWER)\n/.test(text(message))
  );
}

/**
 * Where the turn's input sits: the last user message that is not mail, since
 * mail joins the history ahead of the input on a turn's first model call and
 * after the latest tool result on later ones.
 */
function inputAt(prompt: LanguageModelV4Prompt): number {
  return prompt.findLastIndex(
    (message) => message.role === 'user' && !isMail(message),
  );
}

/** The turn's input; a NEW_TASK envelope carries its task after `Payload:`. */
function input(prompt: LanguageModelV4Prompt): string {
  const at = inputAt(prompt);
  const asked = at === -1 ? '' : text(prompt[at]);
  const payload = asked.indexOf('Payload:\n');
  return payload === -1 ? asked : asked.slice(payload + 'Payload:\n'.length);
}

/** How many tool results this turn has had. */
function results(prompt: LanguageModelV4Prompt): number {
  return prompt
    .slice(inputAt(prompt))
    .filter((message) => message.role === 'tool').length;
}

/** Each mail envelope handed to this model call, as `<sender> <type>: <payload>`, sorted. */
function mail(prompt: LanguageModelV4Prompt): string[] {
  const handedFrom =
    prompt.findLastIndex(
      (message) => message.role === 'assistant' || message.role === 'tool',
    ) + 1;
  return prompt
    .slice(handedFrom)
    .filter(isMail)
    .flatMap((message) => [
      ...text(message).matchAll(
        /Message Type: (?<type>\w+)\nTask name: .+\nSender: (?<sender>.+)\nPayload:\n(?<payload>.+)/g,
      ),
    ])
    .map(
      ({ groups }) =>
        `${groups?.sender} ${groups?.type}: ${groups?.payload ?? ''}`,
    )
    .sort();
}

/** The model's reasoning over the mail handed to this call, one line per envelope, ahead of its answer. */
function reading(
  prompt: LanguageModelV4Prompt,
  answer: LanguageModelV4StreamPart[],
): LanguageModelV4StreamPart[] {
  const handed = mail(prompt);
  if (handed.length === 0) return answer;
  return [
    { type: 'reasoning-start', id: 'reasoning-1' },
    { type: 'reasoning-delta', id: 'reasoning-1', delta: handed.join('\n') },
    { type: 'reasoning-end', id: 'reasoning-1' },
    ...answer,
  ];
}

function root({ prompt }: LanguageModelV4CallOptions) {
  if (results(prompt) > 0) {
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
    return reading(
      prompt,
      call(prompt, 'spawn_agent', {
        agent_type: 'researcher',
        task_name: `source-${angle}`,
        message: `Angle ${angle}: ${query}`,
        fork_turns: 'none',
      }),
    );
  }
  return reading(prompt, reply(`Dispatched three angles on: ${query}`));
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
