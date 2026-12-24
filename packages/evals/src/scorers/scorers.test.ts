import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  exactMatch,
  factuality,
  includes,
  levenshtein,
  sql,
} from '@deepagents/evals/scorers';
import type { JudgeClient } from '@deepagents/evals/scorers';

function judgeClient(choice: string, requests: unknown[]): JudgeClient {
  return {
    chat: {
      completions: {
        create: async (request) => {
          requests.push(request);
          return {
            id: 'chatcmpl-judge',
            object: 'chat.completion',
            created: 0,
            model: 'judge-model',
            choices: [
              {
                index: 0,
                finish_reason: 'tool_calls',
                logprobs: null,
                message: {
                  role: 'assistant',
                  content: null,
                  refusal: null,
                  tool_calls: [
                    {
                      id: 'call-select-choice',
                      type: 'function',
                      function: {
                        name: 'select_choice',
                        arguments: JSON.stringify({
                          choice,
                          reasons: ['The answers agree.'],
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        },
      },
    },
  };
}

describe('built-in scorers', () => {
  it('scores Levenshtein similarity without a package-manager-bound dependency', async () => {
    const result = await levenshtein({
      input: undefined,
      output: 'kitten',
      expected: 'sitting',
    });

    assert.strictEqual(result.score, 4 / 7);
  });

  it('scores an expected object as equal to its JSON output', async () => {
    const args = { input: undefined, output: '{"a":1}', expected: { a: 1 } };

    assert.deepStrictEqual(await exactMatch(args), { score: 1 });
    assert.deepStrictEqual(await includes(args), { score: 1 });
    assert.deepStrictEqual(await levenshtein(args), { score: 1 });
  });

  it('scores an expected array as equal to its JSON output', async () => {
    const args = { input: undefined, output: '[1,2]', expected: [1, 2] };

    assert.deepStrictEqual(await exactMatch(args), { score: 1 });
    assert.deepStrictEqual(await includes(args), { score: 1 });
    assert.deepStrictEqual(await levenshtein(args), { score: 1 });
  });

  it('names the content of an expected object that JSON cannot hold', async () => {
    const expected: Record<string, unknown> = { city: 'Amman' };
    expected.self = expected;
    const args = { input: undefined, output: 'Amman', expected };

    const exact = await exactMatch(args);
    const included = await includes(args);
    const similarity = await levenshtein(args);

    assert.strictEqual(exact.score, 0);
    assert.match(exact.reason ?? '', /city: 'Amman'/);
    assert.strictEqual(included.score, 0);
    assert.match(included.reason ?? '', /city: 'Amman'/);
    assert.ok(similarity.score < 1);
  });

  it('compares a primitive expected by its text and a null one as empty text', async () => {
    const cases = [
      { expected: 'abc', output: 'abc', scores: [1, 1, 1] },
      { expected: '{"a":1}', output: '{"a":1}', scores: [1, 1, 1] },
      { expected: 5, output: '5', scores: [1, 1, 1] },
      { expected: NaN, output: 'NaN', scores: [1, 1, 1] },
      { expected: 5n, output: '5', scores: [1, 1, 1] },
      { expected: true, output: 'true', scores: [1, 1, 1] },
      { expected: null, output: 'null', scores: [0, 1, 0] },
      { expected: undefined, output: '', scores: [1, 1, 1] },
    ];

    const scored = await Promise.all(
      cases.map(async ({ expected, output }) => {
        const args = { input: undefined, output, expected };
        const results = [
          await exactMatch(args),
          await includes(args),
          await levenshtein(args),
        ];
        return { expected, output, scores: results.map(({ score }) => score) };
      }),
    );

    assert.deepStrictEqual(scored, cases);
  });

  it('grades factual and SQL equivalence through a caller-provided OpenAI client', async () => {
    const factualityRequests: unknown[] = [];
    const sqlRequests: unknown[] = [];

    const factualityResult = await factuality({
      model: 'judge-model',
      client: judgeClient('C', factualityRequests),
    })({
      input: 'What is the capital of Jordan?',
      output: 'Amman.',
      expected: 'Amman is the capital of Jordan.',
    });
    const sqlResult = await sql({
      model: 'judge-model',
      client: judgeClient('Correct', sqlRequests),
    })({
      input: 'List every user.',
      output: 'SELECT * FROM users',
      expected: 'SELECT * FROM users',
    });

    assert.deepStrictEqual(factualityResult, {
      score: 1,
      reason: 'The answers agree.',
      metadata: {
        choice: 'C',
        rationale: ['The answers agree.'],
      },
    });
    assert.deepStrictEqual(sqlResult, {
      score: 1,
      reason: 'The answers agree.',
      metadata: {
        choice: 'Correct',
        rationale: ['The answers agree.'],
      },
    });
    assert.strictEqual(factualityRequests.length, 1);
    assert.strictEqual(sqlRequests.length, 1);
  });
});
