import { defineTool } from 'eve/tools';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

/** Sleeps `ms`, or until the turn is cancelled, so a test can hold a child running. */
export default defineTool({
  description: 'Sleep a while.',
  inputSchema: z.object({ ms: z.number() }),
  async execute({ ms }, ctx) {
    await delay(ms, undefined, { signal: ctx.abortSignal });
    return { slept: ms };
  },
});
