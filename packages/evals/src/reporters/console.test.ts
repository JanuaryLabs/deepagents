import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { text } from 'node:stream/consumers';
import { describe, it } from 'node:test';

import type { RunEndData } from '@deepagents/evals/reporters';

describe('consoleReporter', () => {
  it('prints scorer rationale from metadata when reason is missing', async (t) => {
    const runData: RunEndData = {
      runId: 'run-1',
      name: 'SQL Eval',
      model: 'model-x',
      threshold: 0.5,
      summary: {
        totalCases: 1,
        passCount: 0,
        failCount: 1,
        meanScores: { sql: 0.0 },
        totalLatencyMs: 120,
        totalTokensIn: 10,
        totalTokensOut: 20,
      },
      cases: [
        {
          runId: 'run-1',
          index: 0,
          input: { question: 'q' },
          output: 'SELECT 1',
          expected: 'SELECT 2',
          scores: {
            sql: {
              score: 0,
              metadata: {
                rationale:
                  'Judge rationale: output query does not match expected semantics.',
              },
            },
          },
          error: undefined,
          latencyMs: 120,
          tokensIn: 10,
          tokensOut: 20,
        },
      ],
    };

    // The reporter writes to the stdout of its process, so it runs in its own.
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `import { consoleReporter } from '@deepagents/evals/reporters';
         await consoleReporter().onRunEnd(JSON.parse(process.argv[1]));`,
        JSON.stringify(runData),
      ],
      {
        cwd: import.meta.dirname,
        signal: t.signal,
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    const [stdout, closed] = await Promise.all([
      text(child.stdout),
      once(child, 'close'),
    ]);

    assert.deepStrictEqual(closed, [0, null]);
    assert.match(
      stdout,
      /Judge rationale: output query does not match expected semantics\./,
    );
  });
});
