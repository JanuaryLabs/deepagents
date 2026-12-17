import type {
  LanguageModelV4CallOptions,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

import type { ScriptedPart } from './parts.ts';

/** The parts of one step, streamed at once or `chunkDelayInMs` apart. */
export type ScriptedAnswer =
  | readonly ScriptedPart[]
  | {
      readonly parts: readonly ScriptedPart[];
      readonly chunkDelayInMs: number;
    };

export interface ScriptedModelOptions {
  /** Default `test`; eve offers a provider's hosted tools by its name. */
  readonly provider?: string;
  /** Default `test-mock`. */
  readonly modelId?: string;
  /** Throwing fails the model call. */
  readonly answer: (
    call: LanguageModelV4CallOptions,
  ) => ScriptedAnswer | Promise<ScriptedAnswer>;
}

/**
 * A mock model whose every step is a function of its call, so it answers
 * the same in every process of an app and after a restart. A tool call's id
 * is `call-<prompt length>-<part index>`, which a retried step repeats.
 */
export function scriptedModel({
  provider = 'test',
  modelId = 'test-mock',
  answer,
}: ScriptedModelOptions): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    provider,
    modelId,
    doStream: async (call) => {
      const answered = await answer(call);
      const { parts, chunkDelayInMs } =
        'parts' in answered ? answered : { parts: answered, chunkDelayInMs: 0 };
      return {
        stream: simulateReadableStream<LanguageModelV4StreamPart>({
          chunkDelayInMs,
          chunks: [
            { type: 'stream-start', warnings: [] },
            ...parts.map((part, index): LanguageModelV4StreamPart =>
              part.type === 'tool-call'
                ? { ...part, toolCallId: `call-${call.prompt.length}-${index}` }
                : part,
            ),
          ],
        }),
      };
    },
  });
}
