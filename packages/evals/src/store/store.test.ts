import { TemporaryFiles } from '@zukhruf/fs';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { open } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import { Sqlite } from '@zukhruf/testing/sqlite';
import assert from 'node:assert';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { RunStore } from '@deepagents/evals/store';
import type { CaseData, RunSummary, ScoreData } from '@deepagents/evals/store';

/** The host's part: apply the declaration, then construct the store. */
function openStore(database: DatabaseSync): RunStore {
  RunStore.declaration.apply(database, { rows: 'keep' });
  return new RunStore(database);
}

function makeCases(runId: string, count: number): CaseData[] {
  return Array.from({ length: count }, (_, i) => ({
    id: crypto.randomUUID(),
    run_id: runId,
    idx: i,
    input: { question: `q${i}` },
    output: `answer-${i}`,
    expected: `expected-${i}`,
    latency_ms: 100 + i * 10,
    tokens_in: 50 + i,
    tokens_out: 30 + i,
  }));
}

function makeScores(
  caseId: string,
  scorers: Array<{ name: string; score: number; reason?: string }>,
): ScoreData[] {
  return scorers.map((s) => ({
    id: crypto.randomUUID(),
    case_id: caseId,
    scorer_name: s.name,
    score: s.score,
    reason: s.reason,
  }));
}

function createRunInSuite(
  store: RunStore,
  run: { name: string; model: string; config?: Record<string, unknown> },
): { suiteId: string; runId: string } {
  const suite = store.createSuite(`suite-${crypto.randomUUID()}`);
  const runId = store.createRun({
    suite_id: suite.id,
    name: run.name,
    model: run.model,
    config: run.config,
  });
  return { suiteId: suite.id, runId };
}

describe('RunStore', () => {
  it("waits for another process's write transaction and then saves the suite", async () => {
    await using directory = await new TemporaryFiles().directory(
      'evals-store-lock-',
    );
    const path = join(directory.path, 'store.db');
    using db = open(path);
    const store = openStore(db);
    // Another process, such as a CLI eval next to the web runner, writes for 200 ms.
    await using lock = await new Sqlite().writeLock(path, 200);

    const suite = store.createSuite('while-locked');

    assert.strictEqual(store.getSuite(suite.id)?.name, 'while-locked');
  });

  it('creates a suite and returns id and name', () => {
    using db = open(':memory:');
    const store = openStore(db);
    const suite = store.createSuite('accuracy-suite');

    assert.ok(suite.id, 'suite should have an id');
    assert.strictEqual(suite.name, 'accuracy-suite');
    assert.ok(
      suite.created_at > 0,
      'created_at should be a positive timestamp',
    );
  });

  it('creates a run linked to a suite and lists it', () => {
    using db = open(':memory:');
    const store = openStore(db);
    const suite = store.createSuite('linked-suite');
    const runId = store.createRun({
      suite_id: suite.id,
      name: 'run-1',
      model: 'gpt-4',
      config: { temperature: 0.7 },
    });

    const runs = store.listRuns(suite.id);

    assert.strictEqual(runs.length, 1);
    assert.strictEqual(runs[0].id, runId);
    assert.strictEqual(runs[0].suite_id, suite.id);
    assert.strictEqual(runs[0].name, 'run-1');
    assert.strictEqual(runs[0].model, 'gpt-4');
    assert.deepStrictEqual(runs[0].config, { temperature: 0.7 });
    assert.strictEqual(runs[0].status, 'running');
  });

  it('creates a run and retrieves it via getRun', () => {
    using db = open(':memory:');
    const store = openStore(db);
    const { suiteId, runId } = createRunInSuite(store, {
      name: 'run-with-suite',
      model: 'claude-3',
    });

    const run = store.getRun(runId);

    assert.ok(run, 'run should exist');
    assert.strictEqual(run.id, runId);
    assert.strictEqual(run.suite_id, suiteId);
    assert.strictEqual(run.name, 'run-with-suite');
    assert.strictEqual(run.model, 'claude-3');
    assert.strictEqual(run.config, null);
    assert.strictEqual(run.status, 'running');
    assert.strictEqual(run.finished_at, null);
    assert.strictEqual(run.summary, null);
  });

  it('saves cases in batch and retrieves them in idx order', () => {
    using db = open(':memory:');
    const store = openStore(db);
    const { runId } = createRunInSuite(store, {
      name: 'batch-run',
      model: 'gpt-4',
    });
    const cases = makeCases(runId, 5);

    store.saveCases(cases);
    const retrieved = store.getCases(runId);

    assert.strictEqual(retrieved.length, 5);
    assert.deepStrictEqual(
      retrieved.map(({ idx, id, input, output }) => ({
        idx,
        id,
        input,
        output,
      })),
      cases.map(({ id }, i) => ({
        idx: i,
        id,
        input: { question: `q${i}` },
        output: `answer-${i}`,
      })),
    );
  });

  it("throws SQLite's disk-full error when the database runs out of space while saving cases", () => {
    using db = open(':memory:');
    const store = openStore(db);
    const { runId } = createRunInSuite(store, {
      name: 'full-disk-run',
      model: 'gpt-4',
    });
    const [oversized] = makeCases(runId, 1);
    // Capping the page count stands in for a full disk: SQLite ends the
    // transaction itself when a write cannot get another page.
    const pageCount = db.prepare('PRAGMA page_count').get()?.['page_count'];
    assert.strictEqual(typeof pageCount, 'number');
    db.exec(`PRAGMA max_page_count = ${Number(pageCount)}`);

    assert.throws(
      () => store.saveCases([{ ...oversized, output: 'x'.repeat(200_000) }]),
      { errcode: 13, message: /database or disk is full/ },
    );
  });

  it('getFailingCases returns cases with scores below threshold', () => {
    using db = open(':memory:');
    const store = openStore(db);
    const { runId } = createRunInSuite(store, {
      name: 'failing-run',
      model: 'gpt-4',
    });
    const cases = makeCases(runId, 3);
    store.saveCases(cases);

    const scores: ScoreData[] = [
      ...makeScores(cases[0].id, [{ name: 'accuracy', score: 0.9 }]),
      ...makeScores(cases[1].id, [
        { name: 'accuracy', score: 0.3, reason: 'wrong answer' },
      ]),
      ...makeScores(cases[2].id, [{ name: 'accuracy', score: 0.1 }]),
    ];
    store.saveScores(scores);

    const failing = store.getFailingCases(runId, 0.5);

    assert.strictEqual(failing.length, 2);
    const failingIds = failing.map((c) => c.id);
    assert.ok(failingIds.includes(cases[1].id));
    assert.ok(failingIds.includes(cases[2].id));

    const case1 = failing.find((c) => c.id === cases[1].id);
    assert.ok(case1);
    assert.strictEqual(case1.scores.length, 1);
    assert.strictEqual(case1.scores[0].scorer_name, 'accuracy');
    assert.strictEqual(case1.scores[0].score, 0.3);
    assert.strictEqual(case1.scores[0].reason, 'wrong answer');
  });

  it('getRunSummary computes correct aggregates', () => {
    using db = open(':memory:');
    const store = openStore(db);
    const { runId } = createRunInSuite(store, {
      name: 'summary-run',
      model: 'gpt-4',
    });
    const cases = makeCases(runId, 4);
    store.saveCases(cases);

    const scores: ScoreData[] = [
      ...makeScores(cases[0].id, [{ name: 'accuracy', score: 0.8 }]),
      ...makeScores(cases[1].id, [{ name: 'accuracy', score: 0.6 }]),
      ...makeScores(cases[2].id, [{ name: 'accuracy', score: 0.3 }]),
      ...makeScores(cases[3].id, [{ name: 'accuracy', score: 0.9 }]),
    ];
    store.saveScores(scores);

    const summary = store.getRunSummary(runId, 0.5);

    assert.strictEqual(summary.totalCases, 4);
    assert.strictEqual(summary.passCount, 3);
    assert.strictEqual(summary.failCount, 1);

    const expectedMean = (0.8 + 0.6 + 0.3 + 0.9) / 4;
    assert.ok(
      Math.abs(summary.meanScores['accuracy'] - expectedMean) < 0.001,
      `mean accuracy should be ~${expectedMean}, got ${summary.meanScores['accuracy']}`,
    );

    const expectedLatency = cases.reduce((sum, c) => sum + c.latency_ms, 0);
    assert.strictEqual(summary.totalLatencyMs, expectedLatency);

    const expectedTokensIn = cases.reduce((sum, c) => sum + c.tokens_in, 0);
    assert.strictEqual(summary.totalTokensIn, expectedTokensIn);

    const expectedTokensOut = cases.reduce((sum, c) => sum + c.tokens_out, 0);
    assert.strictEqual(summary.totalTokensOut, expectedTokensOut);
  });

  it('listSuites returns suites in descending creation order', async (t) => {
    using db = open(':memory:');
    const store = openStore(db);
    // The store stamps a suite with the clock's millisecond, so the next suite
    // waits until the clock has left the millisecond of the one before.
    const first = store.createSuite('first');
    await waitFor(() => assert.ok(Date.now() > first.created_at), {
      signal: t.signal,
    });
    const second = store.createSuite('second');
    await waitFor(() => assert.ok(Date.now() > second.created_at), {
      signal: t.signal,
    });
    store.createSuite('third');

    const suites = store.listSuites();

    assert.strictEqual(suites.length, 3);
    assert.strictEqual(suites[0].name, 'third');
    assert.strictEqual(suites[1].name, 'second');
    assert.strictEqual(suites[2].name, 'first');

    assert.ok(suites[0].created_at > suites[1].created_at);
    assert.ok(suites[1].created_at > suites[2].created_at);
  });

  it('finishRun updates status and summary', () => {
    using db = open(':memory:');
    const store = openStore(db);
    const { runId } = createRunInSuite(store, {
      name: 'finish-run',
      model: 'gpt-4',
    });

    const summary: RunSummary = {
      totalCases: 10,
      passCount: 8,
      failCount: 2,
      meanScores: { accuracy: 0.85, relevance: 0.72 },
      totalLatencyMs: 5000,
      totalTokensIn: 2000,
      totalTokensOut: 1500,
    };

    store.finishRun(runId, 'completed', summary);

    const run = store.getRun(runId);
    assert.ok(run);
    assert.strictEqual(run.status, 'completed');
    assert.notStrictEqual(run.finished_at, null, 'finished_at should be set');
    assert.ok(
      Number(run.finished_at) >= run.started_at,
      'finished_at >= started_at',
    );
    assert.deepStrictEqual(run.summary, summary);
  });

  it('getRun rejects a stored summary that is not a run summary', () => {
    using db = open(':memory:');
    const store = openStore(db);
    const { runId } = createRunInSuite(store, {
      name: 'corrupt-summary-run',
      model: 'gpt-4',
    });
    db.prepare('UPDATE runs SET summary = ? WHERE id = ?').run(
      JSON.stringify({ totalCases: 'ten' }),
      runId,
    );

    assert.throws(() => store.getRun(runId), {
      name: 'TypeError',
      message: `Unexpected JSON in summary of run ${runId}`,
    });
  });

  it('creates a prompt and lists it', () => {
    using db = open(':memory:');
    const store = openStore(db);
    const prompt = store.createPrompt(
      'test-prompt',
      'You are a test assistant',
    );

    assert.ok(prompt.id);
    assert.strictEqual(prompt.name, 'test-prompt');
    assert.strictEqual(prompt.version, 1);
    assert.strictEqual(prompt.content, 'You are a test assistant');
    assert.ok(prompt.created_at > 0);

    const prompts = store.listPrompts();
    assert.strictEqual(prompts.length, 1);
    assert.strictEqual(prompts[0].id, prompt.id);
  });

  it('getPrompt returns undefined for missing id', () => {
    using db = open(':memory:');
    const store = openStore(db);
    assert.strictEqual(store.getPrompt('nonexistent'), undefined);
  });

  it('deletePrompt removes the prompt', () => {
    using db = open(':memory:');
    const store = openStore(db);
    const prompt = store.createPrompt('to-delete', 'content');
    store.deletePrompt(prompt.id);
    assert.strictEqual(store.getPrompt(prompt.id), undefined);
    assert.strictEqual(store.listPrompts().length, 0);
  });

  it('saving the same prompt name creates a new version', () => {
    using db = open(':memory:');
    const store = openStore(db);
    const v1 = store.createPrompt('unique-name', 'content 1');
    const v2 = store.createPrompt('unique-name', 'content 2');

    assert.strictEqual(v1.version, 1);
    assert.strictEqual(v2.version, 2);

    const prompts = store.listPrompts().filter((p) => p.name === 'unique-name');
    assert.strictEqual(prompts.length, 2);
    assert.strictEqual(prompts[0].version, 2);
    assert.strictEqual(prompts[1].version, 1);
  });

  it('refuses a database that has none of its tables and creates none', () => {
    using db = open(':memory:');

    assert.throws(
      () => new RunStore(db),
      (error) => error instanceof SchemaDriftError,
    );
    assert.deepStrictEqual(
      db.prepare('SELECT name FROM sqlite_schema').all(),
      [],
    );
  });

  it('refuses a database that the first release made, naming the prompts table as stale', () => {
    using db = open(':memory:');
    // The text the first release ran on open (556b5277). No operation of the
    // store makes this shape now: prompts has no version column.
    db.exec(`
CREATE TABLE IF NOT EXISTS suites (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  suite_id TEXT NOT NULL,
  name TEXT NOT NULL,
  model TEXT NOT NULL,
  config TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running', 'completed', 'failed')),
  summary TEXT,
  FOREIGN KEY (suite_id) REFERENCES suites(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_runs_suite_id ON runs(suite_id);
CREATE INDEX IF NOT EXISTS idx_runs_started_at ON runs(started_at);
CREATE TABLE IF NOT EXISTS cases (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  input TEXT NOT NULL,
  output TEXT,
  expected TEXT,
  latency_ms INTEGER,
  tokens_in INTEGER,
  tokens_out INTEGER,
  error TEXT,
  FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_cases_run_id ON cases(run_id);
CREATE TABLE IF NOT EXISTS scores (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL,
  scorer_name TEXT NOT NULL,
  score REAL NOT NULL,
  reason TEXT,
  FOREIGN KEY (case_id) REFERENCES cases(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_scores_case_id ON scores(case_id);
CREATE TABLE IF NOT EXISTS prompts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX IF NOT EXISTS idx_prompts_created_at ON prompts(created_at);
`);

    assert.throws(
      () => new RunStore(db),
      (error) =>
        error instanceof SchemaDriftError &&
        isDeepStrictEqual(error.objects, [
          { name: 'prompts', kind: 'table', drift: 'stale' },
          { name: 'idx_prompts_name_version', kind: 'index', drift: 'missing' },
        ]),
    );
  });

  it('opens a database that the first release made once the host applies the declaration with rows kept, and keeps its prompts', () => {
    using db = open(':memory:');
    // The text the first release ran on open (556b5277), and a prompt saved
    // by that release. No operation of the store makes this shape now.
    db.exec(`
CREATE TABLE IF NOT EXISTS suites (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  suite_id TEXT NOT NULL,
  name TEXT NOT NULL,
  model TEXT NOT NULL,
  config TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running', 'completed', 'failed')),
  summary TEXT,
  FOREIGN KEY (suite_id) REFERENCES suites(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_runs_suite_id ON runs(suite_id);
CREATE INDEX IF NOT EXISTS idx_runs_started_at ON runs(started_at);
CREATE TABLE IF NOT EXISTS cases (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  input TEXT NOT NULL,
  output TEXT,
  expected TEXT,
  latency_ms INTEGER,
  tokens_in INTEGER,
  tokens_out INTEGER,
  error TEXT,
  FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_cases_run_id ON cases(run_id);
CREATE TABLE IF NOT EXISTS scores (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL,
  scorer_name TEXT NOT NULL,
  score REAL NOT NULL,
  reason TEXT,
  FOREIGN KEY (case_id) REFERENCES cases(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_scores_case_id ON scores(case_id);
CREATE TABLE IF NOT EXISTS prompts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX IF NOT EXISTS idx_prompts_created_at ON prompts(created_at);
`);
    const legacyPromptId = crypto.randomUUID();
    db.prepare(
      'INSERT INTO prompts (id, name, content, created_at) VALUES (?, ?, ?, ?)',
    ).run(
      legacyPromptId,
      'legacy-prompt',
      'legacy content',
      Date.UTC(2026, 0, 15),
    );

    RunStore.declaration.apply(db, { rows: 'keep' });
    const store = new RunStore(db);

    const legacyPrompt = store.getPrompt(legacyPromptId);
    assert.strictEqual(legacyPrompt?.name, 'legacy-prompt');
    assert.strictEqual(legacyPrompt.version, 1);
    assert.strictEqual(legacyPrompt.content, 'legacy content');
    assert.strictEqual(
      store.createPrompt('legacy-prompt', 'updated content').version,
      2,
    );
  });

  it('saves multiple scorers per case and retrieves all scores', () => {
    using db = open(':memory:');
    const store = openStore(db);
    const { runId } = createRunInSuite(store, {
      name: 'multi-scorer-run',
      model: 'gpt-4',
    });
    const cases = makeCases(runId, 2);
    store.saveCases(cases);

    const scores: ScoreData[] = [
      ...makeScores(cases[0].id, [
        { name: 'accuracy', score: 0.2, reason: 'wrong' },
        { name: 'relevance', score: 0.1, reason: 'off-topic' },
        { name: 'fluency', score: 0.95 },
      ]),
      ...makeScores(cases[1].id, [
        { name: 'accuracy', score: 0.85 },
        { name: 'relevance', score: 0.4 },
      ]),
    ];
    store.saveScores(scores);

    const failing = store.getFailingCases(runId, 0.5);

    const case0 = failing.find((c) => c.id === cases[0].id);
    assert.ok(case0, 'case 0 should be in failing results');
    assert.strictEqual(case0.scores.length, 2);
    const scorerNames0 = case0.scores.map((s) => s.scorer_name).sort();
    assert.deepStrictEqual(scorerNames0, ['accuracy', 'relevance']);

    const case1 = failing.find((c) => c.id === cases[1].id);
    assert.ok(case1, 'case 1 should be in failing results');
    assert.strictEqual(case1.scores.length, 1);
    assert.strictEqual(case1.scores[0].scorer_name, 'relevance');
    assert.strictEqual(case1.scores[0].score, 0.4);

    const summary = store.getRunSummary(runId, 0.5);
    assert.ok('accuracy' in summary.meanScores);
    assert.ok('relevance' in summary.meanScores);
    assert.ok('fluency' in summary.meanScores);

    const expectedAccuracy = (0.2 + 0.85) / 2;
    assert.ok(
      Math.abs(summary.meanScores['accuracy'] - expectedAccuracy) < 0.001,
    );

    const expectedRelevance = (0.1 + 0.4) / 2;
    assert.ok(
      Math.abs(summary.meanScores['relevance'] - expectedRelevance) < 0.001,
    );
  });
});
