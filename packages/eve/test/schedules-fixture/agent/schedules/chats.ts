import { defineDynamicSchedules } from 'eve/schedules';
import { never } from 'eve/tools/approval';
import { z } from 'zod';

import deepagents from '../channels/deepagents.ts';
import { provider, recordRun } from '../lib/schedules.ts';

/**
 * Schedules whose runs start a chat for their creator through the deepagents
 * channel, with no approvals. The first attempt at each occurrence fails
 * after its send, so the provider delivers the occurrence again.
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
    const delivery = await to(deepagents, {}).send(`remind ${payload.task}`);
    const attempt = await recordRun({
      kind: 'chat',
      executionId: occurrence.executionId,
      sessionId: delivery.sessionId,
    });
    if (attempt === 1) {
      throw new Error(
        `Attempt 1 at ${occurrence.executionId} fails on purpose`,
      );
    }
  },
});
