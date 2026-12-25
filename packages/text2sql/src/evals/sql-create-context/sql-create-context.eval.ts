import { open } from '@zukhruf/sqlite-open';
import { mkdirSync } from 'node:fs';
import OpenAI from 'openai';
import z from 'zod';

import type { Scorer } from '@deepagents/evals';
import {
  RunStore,
  consoleReporter,
  dataset,
  evaluate,
  jsonReporter,
  parseRecordSelection,
  sql,
} from '@deepagents/evals';
import { toSql } from '@deepagents/text2sql';
import sqlite from '@deepagents/text2sql/sqlite';

import { EVAL_MODELS } from '../models.ts';
import TESTS from './sql-create-context.json' with { type: 'json' };

const GEMINI_OPENAI_BASE_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai/';
const SQL_JUDGE_MODEL =
  process.env['SQL_JUDGE_MODEL'] ?? 'gemini-3-flash-preview';
const geminiApiKey =
  process.env['GEMINI_API_KEY'] ?? process.env['GOOGLE_API_KEY'];

const openai = new OpenAI({
  apiKey: geminiApiKey ?? 'missing-key',
  baseURL: GEMINI_OPENAI_BASE_URL,
});
const sqlJudge = sql({ model: SQL_JUDGE_MODEL, client: openai });

const DATASET = Array.from(TESTS.rows).map((item) => ({
  input: {
    question: item.row.question,
    context: item.row.context,
  },
  expected: item.row.answer,
}));

interface CliOptions {
  onlyFailed: boolean;
  rangeSpec?: string;
  help: boolean;
}

function parsePositiveInt(value: string, flag: string): number {
  if (!/^\d+$/.test(value)) {
    throw new Error(`Invalid value "${value}" for ${flag}. Expected integer.`);
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid value "${value}" for ${flag}. Expected >= 1.`);
  }
  return parsed;
}

function parseRange(value: string): string {
  const trimmed = value.trim();
  const separator = trimmed.includes(',') ? ',' : '-';
  const parts = trimmed.split(separator).map((part) => part.trim());
  if (parts.length !== 2) {
    throw new Error(
      `Invalid --range value "${value}". Use "start,end" or "start-end".`,
    );
  }
  const start = parsePositiveInt(parts[0], '--range');
  const end = parsePositiveInt(parts[1], '--range');
  if (end < start) {
    throw new Error(`Invalid --range value "${value}". End must be >= start.`);
  }
  return `${start}-${end}`;
}

function parseCliArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    onlyFailed: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }

    if (arg === '--only-failed') {
      options.onlyFailed = true;
      continue;
    }

    if (arg === '--range') {
      const value = argv[i + 1];
      if (!value) {
        throw new Error('Missing value for --range. Example: --range 1,10');
      }
      options.rangeSpec = parseRange(value);
      i++;
      continue;
    }

    if (arg.startsWith('--range=')) {
      options.rangeSpec = parseRange(arg.slice('--range='.length));
      continue;
    }

    throw new Error(
      `Unknown argument "${arg}". Use --help to see supported options.`,
    );
  }

  return options;
}

function printHelp(): void {
  console.log(`Usage:
  node --env-file .env --no-warnings packages/text2sql/src/evals/sql-create-context/sql-create-context.eval.ts [options]

Options:
  --only-failed        Run only failed cases from the latest completed run
  --range START,END    Scope to a 1-based inclusive range, e.g. --range 1,20
  --range START-END    Same as above, e.g. --range 1-20
                       In range mode, first run executes full range; subsequent runs rerun only failed cases for that same range
  --help, -h           Show this help
`);
}

// The input of each DATASET case, as far as the judge reads it.
const caseInput = z.object({ question: z.string() });

const sqlSemanticMatch: Scorer = async ({ input, output, expected }) => {
  if (geminiApiKey === undefined || geminiApiKey === '') {
    throw new Error(
      'Missing Gemini API key. Set GEMINI_API_KEY (or GOOGLE_API_KEY) to use Gemini as the SQL judge model.',
    );
  }

  const { question } = caseInput.parse(input);
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await sqlJudge({
        input: question,
        output,
        expected: String(expected),
      });
      return result;
    } catch (error) {
      if (attempt === maxAttempts) {
        console.warn(
          `sqlSemanticMatch failed after ${maxAttempts} attempts: ${
            Error.isError(error) ? error.message : String(error)
          }`,
        );
        return { score: 0 };
      }
    }
  }

  return { score: 0 };
};

const cli = parseCliArgs(process.argv.slice(2));
if (cli.help) {
  printHelp();
  process.exit(0);
}

const range =
  cli.rangeSpec !== undefined && cli.rangeSpec !== ''
    ? { spec: cli.rangeSpec, selection: parseRecordSelection(cli.rangeSpec) }
    : undefined;
const suiteName = range
  ? `SQL Create Context [range ${range.spec}]`
  : 'SQL Create Context';
const evalDataset = range
  ? dataset(DATASET).pick(range.selection.indexes)
  : dataset(DATASET);

mkdirSync('.evals', { recursive: true });
const storeDatabase = open('.evals/store.sqlite');
RunStore.declaration.apply(storeDatabase, { rows: 'keep' });

const run = evaluate({
  name: suiteName,
  models: EVAL_MODELS.map((m) => ({ name: m.name, model: m.input.model })),
  dataset: evalDataset,
  task: async (item, variant) => {
    const db = open(':memory:');
    db.exec(item.input.context);

    const adapter = new sqlite.Sqlite({
      grounding: [sqlite.info(), sqlite.tables(), sqlite.constraints()],
      execute: (sql) => db.prepare(sql).all(),
    });

    try {
      const fragments = await adapter.introspect();

      const result = await toSql({
        input: item.input.question,
        adapter,
        fragments,
        model: variant.model,
      });

      return { output: result.sql };
    } finally {
      db.close();
    }
  },
  scorers: { sql: sqlSemanticMatch },
  reporters: [consoleReporter(), jsonReporter()],
  maxConcurrency: 5,
  store: new RunStore(storeDatabase),
});

// Default behavior is failed-only to support iterative debugging loops.
// In range mode this reruns only failed records within that range after the first run.
await run.failed();
