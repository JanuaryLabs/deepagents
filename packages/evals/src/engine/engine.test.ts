import { open } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import assert from 'node:assert';
import type { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { dataset } from '@deepagents/evals/dataset';
import { EvalEmitter, runEval } from '@deepagents/evals/engine';
import type { TaskResult } from '@deepagents/evals/engine';
import { exactMatch } from '@deepagents/evals/scorers';
import { RunStore } from '@deepagents/evals/store';

/** The host's part: apply the declaration, then construct the store. */
function openStore(database: DatabaseSync): RunStore {
  RunStore.declaration.apply(database, { rows: 'keep' });
  return new RunStore(database);
}

interface Item {
  input: string;
  expected: string;
}

const echoTask = async (item: Item) => ({
  output: item.expected,
  usage: { inputTokens: 10, outputTokens: 5 },
});

describe('runEval', () => {
  it('basic run with 3 items computes correct summary', async () => {
    const store = openStore(open(':memory:'));
    const ds = dataset<Item>([
      { input: 'What is 1+1?', expected: '2' },
      { input: 'What is 2+2?', expected: '4' },
      { input: 'What is 3+3?', expected: '6' },
    ]);

    const summary = await runEval({
      name: 'basic-test',
      model: 'test-model',
      dataset: ds,
      task: echoTask,
      scorers: { exact: exactMatch },
      store,
    });

    assert.strictEqual(summary.totalCases, 3);
    assert.strictEqual(summary.passCount, 3);
    assert.strictEqual(summary.failCount, 0);
    assert.strictEqual(summary.meanScores['exact'], 1.0);
    assert.strictEqual(summary.totalTokensIn, 30);
    assert.strictEqual(summary.totalTokensOut, 15);
  });

  it('task error continues execution and records score 0', async () => {
    const store = openStore(open(':memory:'));
    const emitter = new EvalEmitter();
    const errors: Array<{ index: number; error: string }> = [];
    emitter.on('case:error', (data) => void errors.push(data));

    const ds = dataset<Item>([
      { input: 'ok-1', expected: 'ok-1' },
      { input: 'fail', expected: 'fail' },
      { input: 'ok-2', expected: 'ok-2' },
    ]);

    const failingTask = async (item: Item) => {
      if (item.input === 'fail') {
        throw new Error('intentional failure');
      }
      return {
        output: item.expected,
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    };

    const summary = await runEval({
      name: 'error-test',
      model: 'test-model',
      dataset: ds,
      task: failingTask,
      scorers: { exact: exactMatch },
      store,
      emitter,
      maxConcurrency: 1,
    });

    assert.strictEqual(summary.totalCases, 3);
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0].index, 1);
    assert.match(errors[0].error, /intentional failure/);
    assert.strictEqual(summary.passCount, 2);
    assert.strictEqual(summary.failCount, 1);
  });

  it('records the content of a thrown object that JSON cannot hold', async () => {
    const store = openStore(open(':memory:'));
    const emitter = new EvalEmitter();
    const errors: string[] = [];
    const reasons: Array<string | undefined> = [];
    let runId = '';
    emitter.on('run:start', (data) => {
      runId = data.runId;
    });
    emitter.on('case:error', (data) => void errors.push(data.error));
    emitter.on(
      'case:scored',
      (data) => void reasons.push(data.scores['exact'].reason),
    );
    const thrown: Record<string, unknown> = { code: 'quota' };
    thrown.self = thrown;
    const failingTask = () => {
      const { promise, reject } = Promise.withResolvers<TaskResult>();
      reject(thrown);
      return promise;
    };

    await runEval({
      name: 'circular-error-test',
      model: 'test-model',
      dataset: dataset<Item>([{ input: 'q', expected: 'a' }]),
      task: failingTask,
      scorers: { exact: exactMatch },
      store,
      emitter,
    });

    const text = "<ref *1> { code: 'quota', self: [Circular *1] }";
    assert.deepStrictEqual(errors, [text]);
    assert.deepStrictEqual(reasons, [`Task failed: ${text}`]);
    assert.deepStrictEqual(
      store.getCases(runId).map((row) => row.error),
      [JSON.stringify({ message: text })],
    );
  });

  it('concurrency limit is respected', async (t) => {
    const store = openStore(open(':memory:'));
    const items = Array.from({ length: 6 }, (_, i) => ({
      input: `q${i}`,
      expected: `a${i}`,
    }));

    // A started case holds its slot until the test finishes it.
    const finishers: Array<() => void> = [];
    const heldTask = (item: Item) => {
      const { promise, resolve } = Promise.withResolvers<TaskResult>();
      finishers.push(() =>
        resolve({
          output: item.expected,
          usage: { inputTokens: 10, outputTokens: 5 },
        }),
      );
      return promise;
    };
    const assertStarted = async (count: number) => {
      await waitFor(() => assert.ok(finishers.length >= count), {
        signal: t.signal,
      });
      assert.strictEqual(finishers.length, count);
    };

    const run = runEval({
      name: 'concurrency-test',
      model: 'test-model',
      dataset: dataset<Item>(items),
      task: heldTask,
      scorers: { exact: exactMatch },
      store,
      maxConcurrency: 2,
    });

    for (const index of items.keys()) {
      await assertStarted(Math.min(index + 2, items.length));
      finishers[index]();
    }
    assert.strictEqual((await run).totalCases, items.length);
  });

  it('timeout records case as error with timeout exceeded message', async () => {
    const store = openStore(open(':memory:'));
    const emitter = new EvalEmitter();
    const errors: Array<{ index: number; error: string }> = [];
    emitter.on('case:error', (data) => void errors.push(data));

    const ds = dataset<Item>([{ input: 'slow', expected: 'slow' }]);

    const { promise: neverSettled } = Promise.withResolvers<TaskResult>();
    const hangingTask = () => neverSettled;

    const summary = await runEval({
      name: 'timeout-test',
      model: 'test-model',
      dataset: ds,
      task: hangingTask,
      scorers: { exact: exactMatch },
      store,
      emitter,
      timeout: 50,
    });

    assert.strictEqual(summary.totalCases, 1);
    assert.strictEqual(summary.failCount, 1);
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0].error, /timeout exceeded/);
  });

  it('events are emitted in correct order with maxConcurrency=1', async () => {
    const store = openStore(open(':memory:'));
    const emitter = new EvalEmitter();
    const events: string[] = [];

    emitter.on('run:start', () => void events.push('run:start'));
    emitter.on('case:start', (d) => void events.push(`case:start(${d.index})`));
    emitter.on(
      'case:scored',
      (d) => void events.push(`case:scored(${d.index})`),
    );
    emitter.on('run:end', () => void events.push('run:end'));

    const ds = dataset<Item>([
      { input: 'a', expected: 'a' },
      { input: 'b', expected: 'b' },
    ]);

    await runEval({
      name: 'event-order-test',
      model: 'test-model',
      dataset: ds,
      task: echoTask,
      scorers: { exact: exactMatch },
      store,
      emitter,
      maxConcurrency: 1,
    });

    assert.deepStrictEqual(events, [
      'run:start',
      'case:start(0)',
      'case:scored(0)',
      'case:start(1)',
      'case:scored(1)',
      'run:end',
    ]);
  });

  it('store persistence: cases and run status are persisted after completion', async () => {
    const store = openStore(open(':memory:'));
    const emitter = new EvalEmitter();
    let capturedRunId = '';
    emitter.on('run:start', (d) => {
      capturedRunId = d.runId;
    });

    const ds = dataset<Item>([
      { input: 'x', expected: 'x' },
      { input: 'y', expected: 'y' },
      { input: 'z', expected: 'z' },
    ]);

    await runEval({
      name: 'persistence-test',
      model: 'test-model',
      dataset: ds,
      task: echoTask,
      scorers: { exact: exactMatch },
      store,
      emitter,
    });

    assert.ok(
      capturedRunId,
      'runId should have been captured from run:start event',
    );

    const cases = store.getCases(capturedRunId);
    assert.strictEqual(cases.length, 3);

    const run = store.getRun(capturedRunId);
    assert.ok(run, 'run should exist in store');
    assert.strictEqual(run.status, 'completed');
    assert.ok(run.summary, 'run should have a summary');
    assert.strictEqual(run.summary.totalCases, 3);
    assert.strictEqual(run.summary.passCount, 3);
  });
});
