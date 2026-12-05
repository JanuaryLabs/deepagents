import { join } from 'node:path';

import { defineAgent } from '@deepagents/agent';
import { codex } from '@deepagents/agent/providers/codex';
import { schedules } from '@deepagents/agent/schedules';
import { fileTelemetry } from '@deepagents/devtool/traces';

import instructions from './instructions.ts';
import sandbox from './sandbox.ts';

export const scheduled = schedules({
  queue: 'scheduled-tasks',
  reconciliationIntervalMs: 5_000,
  workerOptions: { pollingIntervalSeconds: 0.5 },
});
export const traceTelemetry = fileTelemetry({
  path: join(import.meta.dirname, 'telemetry.jsonl'),
});
export default defineAgent({
  name: 'scheduled-assistant',
  model: codex('gpt-5.5'),
  sandbox,
  instructions,
  plugins: [scheduled, traceTelemetry],
});
