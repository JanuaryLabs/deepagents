import { openai } from '@ai-sdk/openai';

import { defineAgent } from '@deepagents/agent';
import { fileTelemetry } from '@deepagents/devtool/traces';

import instructions from './instructions.ts';
import sandbox from './sandbox.ts';
import planner from './subagents/planner/agent.ts';

export const traceTelemetry = fileTelemetry({
  path: './telemetry.json',
});

export default defineAgent({
  name: 'ResearchBot',
  model: openai('gpt-5.6-luna'),
  sandbox,
  instructions,
  subagents: [planner],
  plugins: [traceTelemetry],
});
