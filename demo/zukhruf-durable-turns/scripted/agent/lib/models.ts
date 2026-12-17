import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

/**
 * The test's models, copied over `agent/lib/models.ts` before `eve build`.
 * The root spawns a specialist with the person's message, waits for it, and
 * answers with the mail its turn was handed; the specialist answers its task.
 * Each refuses to run when it is offered the wrong skills: only the
 * specialist has `explain-fifo`.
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

/** The tools this conversation has called, in order. */
function called(prompt: LanguageModelV4Prompt): string[] {
  return prompt.flatMap((message) =>
    message.role === 'assistant'
      ? message.content.flatMap((part) =>
          part.type === 'tool-call' ? [part.toolName] : [],
        )
      : [],
  );
}

/** Each mail envelope handed to this conversation, as `<sender> <type>: <payload>`. */
function mail(prompt: LanguageModelV4Prompt): string[] {
  return texts(prompt).flatMap((text) =>
    [
      ...text.matchAll(
        /Message Type: (?<type>\w+)\nTask name: .+\nSender: (?<sender>.+)\nPayload:\n(?<payload>.+)/g,
      ),
    ].map(
      ({ groups }) =>
        `${groups?.sender} ${groups?.type}: ${groups?.payload ?? ''}`,
    ),
  );
}

/** Whether any part of the call, its system prompt included, names the skill. */
function offersFifoSkill(prompt: LanguageModelV4Prompt): boolean {
  return JSON.stringify(prompt).includes('explain-fifo');
}

function root({ prompt }: LanguageModelV4CallOptions) {
  if (offersFifoSkill(prompt)) {
    throw new Error("The scripted root was offered the specialist's skill");
  }
  const done = called(prompt);
  if (!done.includes('spawn_agent')) {
    return call(prompt, 'spawn_agent', {
      agent_type: 'specialist',
      task_name: 'fifo',
      message: input(prompt),
      fork_turns: 'none',
    });
  }
  if (!done.includes('wait_agent')) {
    return call(prompt, 'wait_agent', { timeout_ms: 120_000 });
  }
  return reply(['Specialist answered:', ...mail(prompt)].join('\n'));
}

function specialist({ prompt }: LanguageModelV4CallOptions) {
  if (!offersFifoSkill(prompt)) {
    throw new Error('The scripted specialist was offered no explain-fifo');
  }
  return reply(`Strict FIFO: ${input(prompt)}`);
}

function scripted(
  modelId: string,
  answer: (options: LanguageModelV4CallOptions) => LanguageModelV4StreamPart[],
) {
  return {
    model: new MockLanguageModelV4({
      provider: 'test',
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
  root: scripted('root-mock', root),
  specialist: scripted('specialist-mock', specialist),
};
