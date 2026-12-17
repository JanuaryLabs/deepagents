import pg from 'pg';

import { postgresScheduleProvider } from '@deepagents/eve/schedules';

const env = process.env;

export const pool = new pg.Pool({
  connectionString: env.TEST_WORLD_URL,
  max: 3,
  application_name: `eve-schedules-${env.PORT}`,
});

export const provider = postgresScheduleProvider({ pool });

/** Each run of a schedule's callback, as the test reads them: the occurrence, the process and the session it reached. */
export async function recordRun(run: {
  readonly kind: 'dynamic' | 'static';
  readonly executionId: string;
  readonly sessionId: string;
}): Promise<void> {
  await pool.query(
    'INSERT INTO schedule_runs (kind, execution_id, port, session_id) VALUES ($1, $2, $3, $4)',
    [run.kind, run.executionId, env.PORT, run.sessionId],
  );
}
