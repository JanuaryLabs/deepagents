import type {
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { defineDynamic } from 'eve/models';

/**
 * The test's model, copied over `agent/lib/model.ts` before `eve build`.
 * "In a minute: <task>" schedules the task with a one-minute delay, and the
 * tool's result is answered "Scheduled."; "Scheduled task: <task>" is
 * answered "Done: <task>".
 */

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function lastUserText(prompt: LanguageModelV4Prompt): string {
  const user = prompt.findLast((message) => message.role === 'user');
  return (user?.content ?? [])
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('');
}

function text(delta: string): LanguageModelV4StreamPart[] {
  return [
    { type: 'text-start', id: 'text-1' },
    { type: 'text-delta', id: 'text-1', delta },
    { type: 'text-end', id: 'text-1' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: undefined },
      usage,
    },
  ];
}

function answer(prompt: LanguageModelV4Prompt): LanguageModelV4StreamPart[] {
  if (prompt.at(-1)?.role === 'tool') return text('Scheduled.');
  const asked = lastUserText(prompt);
  const later = /^In a minute: (?<task>.+)$/.exec(asked)?.groups?.task;
  if (later !== undefined) {
    return [
      {
        type: 'tool-call',
        toolCallId: `call-${prompt.length}`,
        toolName: 'schedule__tasks__create',
        input: JSON.stringify({
          name: 'task',
          expression: { type: 'delay', minutes: 1 },
          payload: { task: later },
        }),
      },
      {
        type: 'finish',
        finishReason: { unified: 'tool-calls', raw: undefined },
        usage,
      },
    ];
  }
  const due = /^Scheduled task: (?<task>.+)$/.exec(asked)?.groups?.task;
  if (due !== undefined) return text(`Done: ${due}`);
  throw new Error(`The scripted model has no answer for: ${asked}`);
}

const scripted = new MockLanguageModelV4({
  provider: 'test',
  modelId: 'test-mock',
  doStream: async ({ prompt }) => ({
    stream: simulateReadableStream<LanguageModelV4StreamPart>({
      chunkDelayInMs: 0,
      chunks: [{ type: 'stream-start', warnings: [] }, ...answer(prompt)],
    }),
  }),
});

export const model = defineDynamic(() => ({
  model: scripted,
  modelContextWindowTokens: 64_000,
}));
