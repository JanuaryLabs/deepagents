import { defineInstructions } from '@deepagents/agent';
import { role } from '@deepagents/context';

export default defineInstructions(
  role('Complete scheduled work autonomously and return a concise result.'),
);
