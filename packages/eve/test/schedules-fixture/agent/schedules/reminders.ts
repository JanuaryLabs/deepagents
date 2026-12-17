import { defineDynamicSchedules } from 'eve/schedules';
import { never } from 'eve/tools/approval';
import { z } from 'zod';

import { reminder } from '../lib/reminder.ts';
import { provider, recordRun } from '../lib/schedules.ts';

/**
 * Reminders the scripted model manages through eve's generated tools, with
 * no approvals. Each run starts a reminder session and records it; on a
 * process with `TEST_SCHEDULES_HANG=1`, the run then never returns, so the
 * test can kill the process mid-delivery.
 */
export default defineDynamicSchedules({
  inputSchema: z.object({ task: z.string() }).strict(),
  provider,
  approval: {
    create: never(),
    update: never(),
    enable: never(),
    disable: never(),
    invoke: never(),
    delete: never(),
  },
  auth: () => ({ attributes: {} }),
  async run({ payload, occurrence, to }) {
    const delivery = await to(reminder, { address: 'reminders' }).send(
      `remind ${payload.task}`,
    );
    await recordRun({
      kind: 'dynamic',
      executionId: occurrence.executionId,
      sessionId: delivery.sessionId,
    });
    if (process.env.TEST_SCHEDULES_HANG === '1') {
      await new Promise<never>(() => undefined);
    }
  },
});
