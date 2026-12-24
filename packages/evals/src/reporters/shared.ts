import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { ScorerResult } from '../scorers/index.ts';
import { generateFilename } from './format.ts';
import type { CaseResult, Reporter, RunEndData } from './types.ts';

const DEFAULT_OUTPUT_DIR = '.evals/reports';

export function resolveOutputDir(outputDir?: string): string {
  return outputDir ?? DEFAULT_OUTPUT_DIR;
}

export function getReportPath(
  outputDir: string,
  name: string,
  runId: string,
  ext: string,
): string {
  return join(outputDir, generateFilename(name, runId, ext));
}

export async function writeRunReportFile(
  outputDir: string,
  name: string,
  runId: string,
  ext: string,
  content: string,
): Promise<void> {
  await mkdir(outputDir, { recursive: true });
  await writeFile(getReportPath(outputDir, name, runId, ext), content, 'utf-8');
}

/** A falsy error, such as an empty string, is no error. */
export function hasError(result: CaseResult): boolean {
  return Boolean(result.error);
}

/** The score of one scorer. A case can lack a scorer that the run has. */
export function findScore(
  result: CaseResult,
  scorerName: string,
): ScorerResult | undefined {
  const scores: Partial<Record<string, ScorerResult>> = result.scores;
  return scores[scorerName];
}

export function getCaseStatus(
  result: CaseResult,
  threshold: number,
): 'error' | 'pass' | 'fail' {
  if (hasError(result)) return 'error';
  const passed = Object.values(result.scores).every(
    (s) => s.score >= threshold,
  );
  return passed ? 'pass' : 'fail';
}

export function createRunEndFileReporter(options: {
  outputDir?: string;
  ext: string;
  render: (data: RunEndData) => string | Promise<string>;
}): Reporter {
  const outputDir = resolveOutputDir(options.outputDir);

  return {
    async onRunEnd(data) {
      const content = await options.render(data);
      await writeRunReportFile(
        outputDir,
        data.name,
        data.runId,
        options.ext,
        content,
      );
    },
  };
}
