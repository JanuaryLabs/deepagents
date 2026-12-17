import type {
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { defineAgent } from 'eve';
import type { StoredHistoryMessage } from 'eve/experimental/compaction';
import { randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import pg from 'pg';

import {
  regenerateCompaction,
  regenerateMarks,
} from '@deepagents/eve/regenerate';

const env = process.env;

const marks = regenerateMarks({
  pool: new pg.Pool({ connectionString: env.TEST_WORLD_URL, max: 2 }),
});

/** The deltas of the "markdown" answer: bold and a link, as a model writes them. */
const markdownDeltas = [
  'Here is ',
  '**bold**',
  ' and a ',
  '[link](https://example.com/docs)',
  '.',
];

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

function call(
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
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

/**
 * Appends every prompt it reads to `TEST_PROMPTS_FILE`, one JSON line each.
 * By the last user message: "write:<text>" calls `write_note`, "inspect"
 * calls `inspect`, "slow" streams 40 deltas 100 ms apart, "markdown"
 * streams `markdownAnswer` in five deltas and "fail" throws; a tool result
 * and anything else get `answer <id>`, an id of its own for every answer.
 */
const model = new MockLanguageModelV4({
  provider: 'test',
  modelId: 'test-mock',
  doStream: async ({ prompt }) => {
    const answer = `answer ${randomUUID()}`;
    await appendFile(
      env.TEST_PROMPTS_FILE ?? '',
      `${JSON.stringify(prompt)}\n`,
    );
    const text = lastText(prompt);
    if (text === 'fail') throw new Error('model crashed');
    const id = `call-${prompt.length}`;
    const write = /^write:(.+)$/.exec(text);
    const slow = text === 'slow';
    const parts: LanguageModelV4StreamPart[] =
      prompt.at(-1)?.role !== 'tool' && write !== null
        ? call(id, 'write_note', { text: write[1] })
        : prompt.at(-1)?.role !== 'tool' && text === 'inspect'
          ? call(id, 'inspect', {})
          : [
              { type: 'text-start', id: 'text-1' },
              ...(text === 'markdown'
                ? markdownDeltas
                : Array.from({ length: slow ? 40 : 1 }, () => answer)
              ).map((delta): LanguageModelV4StreamPart => ({
                type: 'text-delta',
                id: 'text-1',
                delta,
              })),
              { type: 'text-end', id: 'text-1' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: undefined },
                usage,
              },
            ];
    return {
      stream: simulateReadableStream<LanguageModelV4StreamPart>({
        chunkDelayInMs: slow ? 100 : 0,
        chunks: [{ type: 'stream-start', warnings: [] }, ...parts],
      }),
    };
  },
});

/** The question whose regenerate fails its compaction: asked twice in a row, the second time is the regenerate's re-send. */
const breaksCompaction = 'compaction breaks';

function userText(message: StoredHistoryMessage): string | undefined {
  if (message.role !== 'user') return undefined;
  return typeof message.content === 'string'
    ? message.content
    : message.content
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('');
}

const regenerating = regenerateCompaction(marks);

export default defineAgent({
  model,
  modelContextWindowTokens: 64_000,
  experimental: {
    workflow: { world: '#world', retention: 'default' },
    /** Throws, as a broken strategy would, when the last two questions are `breaksCompaction`. */
    compaction: async (ctx, below) => {
      const asked = ctx.history.flatMap((message) => userText(message) ?? []);
      if (
        asked.length >= 2 &&
        asked.slice(-2).every((text) => text === breaksCompaction)
      ) {
        throw new Error('compaction broke');
      }
      return regenerating(ctx, below);
    },
  },
});
