import { TemporaryFiles } from '@zukhruf/fs';
import assert from 'node:assert';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import z from 'zod';

import {
  Checkpoint,
  CheckpointUnreadableError,
  jsonCodec,
} from '@deepagents/text2sql';

const temporaryFiles = new TemporaryFiles();

describe('Checkpoint — concurrent saves', () => {
  it('resumes every entry that a concurrent run stored before it stopped', async () => {
    await using directory = await temporaryFiles.directory('checkpoint-test-');
    const codec = jsonCodec(z.string());
    const inputs = Array.from({ length: 200 }, (_, i) => i);
    // A large first output makes every save of the run large, so a save that
    // started early can still be writing when a later one finishes.
    const outputOf = (input: number) =>
      `output ${input}`.repeat(input === 0 ? 20_000 : 1);

    // Writes that run at the same time finish out of order only some of the
    // time, so the run repeats, each time on a new file.
    const runs = 5;
    const recomputedByRun: number[][] = [];
    const outputsByRun: string[][] = [];
    for (let run = 0; run < runs; run += 1) {
      const file = path.join(directory.path, `checkpoint-${run}.json`);
      const first = await Checkpoint.load({ path: file, clock: globalThis });
      const point = first.point('step', codec);
      await Promise.all(
        inputs.map((input) =>
          point.through(input, async () => {
            // The outputs arrive over several turns of the event loop, so new
            // entries come in while an earlier save still writes.
            for (let turn = 0; turn < input % 7; turn += 1)
              await setImmediate();
            return outputOf(input);
          }),
        ),
      );

      const resumed = await Checkpoint.load({ path: file, clock: globalThis });
      const recomputed: number[] = [];
      const outputs = await Promise.all(
        inputs.map((input) =>
          resumed.point('step', codec).through(input, async () => {
            recomputed.push(input);
            return 'recomputed';
          }),
        ),
      );

      recomputedByRun.push(recomputed);
      outputsByRun.push(outputs);
    }

    const stored = inputs.map(outputOf);
    assert.deepStrictEqual(
      recomputedByRun,
      Array.from({ length: runs }, () => []),
    );
    assert.deepStrictEqual(
      outputsByRun,
      Array.from({ length: runs }, () => stored),
    );
  });
});

describe('Checkpoint — unreadable file', () => {
  it('rejects a file with a malformed point and leaves its stored outputs on disk', async () => {
    await using directory = await temporaryFiles.directory('checkpoint-test-');
    const file = path.join(directory.path, 'checkpoint.json');
    const content = JSON.stringify({
      points: {
        good: {
          committed: true,
          entries: [{ inputHash: 'abc', output: 'paid output' }],
        },
        malformed: { committed: true },
      },
    });
    await writeFile(file, content);

    await assert.rejects(
      Checkpoint.load({ path: file, clock: globalThis }),
      (error) =>
        CheckpointUnreadableError.isInstance(error) &&
        error.path === file &&
        error.message.includes(file) &&
        error.cause instanceof z.ZodError,
    );
    assert.strictEqual(await readFile(file, 'utf8'), content);
  });
});
