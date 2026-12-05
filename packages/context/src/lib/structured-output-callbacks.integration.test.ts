import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';

import {
  ContextEngine,
  InMemoryContextStore,
  structuredOutput,
  user,
} from '@deepagents/context';

import { usage } from '../../test/helpers/usage.ts';

function oneStepOutput(chatId: string) {
  return structuredOutput({
    model: new MockLanguageModelV4({
      doStream: async () => ({
        stream: ReadableStream.from([
          { type: 'text-start' as const, id: 'result' },
          {
            type: 'text-delta' as const,
            id: 'result',
            delta: '{"decision":"silent"}',
          },
          { type: 'text-end' as const, id: 'result' },
          {
            type: 'finish' as const,
            finishReason: { unified: 'stop' as const, raw: undefined },
            usage,
          },
        ]),
      }),
    }),
    context: new ContextEngine({
      store: new InMemoryContextStore(),
      chatId,
      userId: 'observer',
    }).set(user('Inspect the event and decide whether to notify.')),
    schema: z.object({ decision: z.literal('silent') }),
  });
}

void test('structured stream calls onStepEnd once for a one-step run', async () => {
  let stepEnds = 0;

  const result = await oneStepOutput('step-end').stream({
    onStepEnd: () => {
      stepEnds++;
    },
  });
  await result.consumeStream();

  assert.deepStrictEqual(await result.output, { decision: 'silent' });
  assert.strictEqual(stepEnds, 1);
});

void test('structured stream calls onStart once', async () => {
  let starts = 0;

  const result = await oneStepOutput('start').stream({
    onStart: () => {
      starts++;
    },
  });
  await result.consumeStream();

  assert.deepStrictEqual(await result.output, { decision: 'silent' });
  assert.strictEqual(starts, 1);
});
