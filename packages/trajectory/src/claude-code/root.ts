import { join } from 'node:path';

/**
 * Where Claude Code keeps its store, worked out from the environment the host
 * passes in: `CLAUDE_CONFIG_DIR` when it is set and not empty, else
 * `<HOME>/.claude`. A relative `CLAUDE_CONFIG_DIR` is returned as given, and
 * the CLI reads it against its own working directory, as the store's file
 * reads do against the host's. The function reads no ambient state (ADR 0005),
 * so a host passes its own env: `claudeCodeRoot({ ...process.env, HOME: homedir() })`.
 */
export function claudeCodeRoot(env: {
  readonly CLAUDE_CONFIG_DIR?: string;
  readonly HOME: string;
}): string {
  const configured = env.CLAUDE_CONFIG_DIR ?? '';
  return configured === '' ? join(env.HOME, '.claude') : configured;
}
