import type { WallClock } from '@zukhruf/async';

import { createLanguageModelProvider } from '../language-model-provider.ts';
import type { ClaudeCodeLimitState } from './plan-limit.ts';
import { ClaudeCodeModels } from './provider.ts';

export interface ClaudeCodeOptions {
  /**
   * The environment of Claude Code, whose `PATH` finds `claude`, less each
   * credential but the plan login. `ANTHROPIC_BASE_URL` stays, so a pool of
   * logins can answer. Default: `process.env`, as for the `env` option of
   * `child_process.spawn`.
   */
  env?: NodeJS.ProcessEnv;
  /** What the waits run on: `globalThis` in a host, a fake clock in a test. */
  clock: WallClock;
  /**
   * Told when a request has waited two minutes for the limit of the plan, and
   * when no request has waited two minutes any longer. When it throws, the
   * requests go on, and the failure is a process warning.
   */
  onLimit?: (state: ClaudeCodeLimitState) => void;
}

/** Creates AI SDK models that answer through a Claude Code session on this machine's plan login. */
export function createClaudeCode({ env, clock, onLimit }: ClaudeCodeOptions) {
  const models = new ClaudeCodeModels({
    env: env ?? process.env,
    clock,
    onLimit,
  });
  return createLanguageModelProvider(
    (modelId) => models.languageModel(modelId),
    [],
  );
}

export const claudeCode = createClaudeCode({ clock: globalThis });

export { ClaudeCodeError, type ClaudeCodeErrorCode } from './errors.ts';
export type { ClaudeCodeLimitState } from './plan-limit.ts';
