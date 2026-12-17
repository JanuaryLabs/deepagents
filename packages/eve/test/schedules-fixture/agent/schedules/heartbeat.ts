import { defineSchedule } from 'eve/schedules';

import { recordRun } from '../lib/schedules.ts';

/** An authored schedule every minute, which no replica runs while it sets `EVE_SCHEDULES_DISABLED=1` (ADR 0010). */
export default defineSchedule({
  cron: '* * * * *',
  async run() {
    await recordRun({
      kind: 'static',
      executionId: new Date().toISOString(),
      sessionId: '',
    });
  },
});
