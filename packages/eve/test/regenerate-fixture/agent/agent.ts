import { defineAgent } from 'eve';
import type { StoredHistoryMessage } from 'eve/experimental/compaction';
import { randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import pg from 'pg';

import {
  scriptedModel,
  text,
  toolCall,
  userText,
} from '@deepagents/eve-testing/model';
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

/**
 * Appends every prompt it reads to `TEST_PROMPTS_FILE`, one JSON line each.
 * By the last user message: "write:<text>" calls `write_note`, "inspect"
 * calls `inspect`, "slow" streams 40 deltas 100 ms apart, "markdown"
 * streams `markdownAnswer` in five deltas and "fail" throws; a tool result
 * and anything else get `answer <id>`, an id of its own for every answer.
 */
const model = scriptedModel({
  answer: async ({ prompt }) => {
    const answer = `answer ${randomUUID()}`;
    await appendFile(
      env.TEST_PROMPTS_FILE ?? '',
      `${JSON.stringify(prompt)}\n`,
    );
    const input = userText(prompt.at(-1));
    if (input === 'fail') throw new Error('model crashed');
    const write = /^write:(.+)$/.exec(input);
    if (write !== null) return toolCall('write_note', { text: write[1] });
    if (input === 'inspect') return toolCall('inspect', {});
    if (input === 'markdown') return text(markdownDeltas);
    if (input === 'slow') {
      return {
        parts: text(Array.from({ length: 40 }, () => answer)),
        chunkDelayInMs: 100,
      };
    }
    return text(answer);
  },
});

/** The question whose regenerate fails its compaction: asked twice in a row, the second time is the regenerate's re-send. */
const breaksCompaction = 'compaction breaks';

function question(message: StoredHistoryMessage): string | undefined {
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
      const asked = ctx.history.flatMap((message) => question(message) ?? []);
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
