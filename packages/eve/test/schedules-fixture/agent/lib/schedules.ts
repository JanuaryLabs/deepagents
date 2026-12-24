import pg from 'pg';

import { postgresScheduleProvider } from '@deepagents/eve/schedules';

const env = process.env;

export const pool = new pg.Pool({
  connectionString: env.TEST_WORLD_URL,
  max: 3,
  application_name: `eve-schedules-${env.PORT ?? ''}`,
});

export const provider = postgresScheduleProvider({ pool });

/**
 * Each run of a schedule's callback, as the test reads them: the occurrence,
 * the process and the session it reached. Resolves with the run's attempt at
 * the occurrence, 1 for the first.
 */
export async function recordRun(run: {
  readonly kind: 'dynamic' | 'static' | 'chat';
  readonly executionId: string;
  readonly sessionId: string;
}): Promise<number> {
  const { rows } = await pool.query<{ attempt: number }>(
    `WITH recorded AS (
       INSERT INTO schedule_runs (kind, execution_id, port, session_id) VALUES ($1, $2, $3, $4)
     )
     SELECT count(*)::int + 1 AS attempt FROM schedule_runs WHERE execution_id = $2`,
    [run.kind, run.executionId, env.PORT, run.sessionId],
  );
  return rows[0]?.attempt ?? 1;
}
