import { defineDynamicSchedules } from 'eve/schedules';
import { never } from 'eve/tools/approval';
import { z } from 'zod';

import { postgresScheduleProvider } from '@deepagents/eve/schedules';

import deepagents from '../channels/deepagents.ts';
import { pool } from '../lib/database.ts';

/**
 * The person's own tasks, which the agent schedules when asked. A change
 * needs no approval: each schedule belongs to its creator (`byPrincipal`),
 * and a scheduled chat has no one present to answer one. Every occurrence
 * starts a new chat for the creator.
 */
export default defineDynamicSchedules({
  description: 'Schedule a task the agent completes on its own, later.',
  inputSchema: z.object({ task: z.string().min(1) }).strict(),
  provider: postgresScheduleProvider({ pool }),
  approval: {
    create: never(),
    update: never(),
    enable: never(),
    disable: never(),
    invoke: never(),
    delete: never(),
  },
  auth: () => ({ attributes: {} }),
  async run({ payload, to }) {
    await to(deepagents, {}).send(`Scheduled task: ${payload.task}`);
  },
});
