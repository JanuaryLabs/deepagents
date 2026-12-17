import { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';

/**
 * The provider's schedules, the occurrences the clock has made of them and
 * not yet delivered, and the results of eve's retried operations, in `public`.
 */
export function scheduleDeclaration(): PostgresDeclaration {
  return new PostgresDeclaration(
    [
      `CREATE TABLE public.eve_schedules (
  collection TEXT NOT NULL,
  namespace TEXT NOT NULL,
  name TEXT NOT NULL,
  schedule_id TEXT NOT NULL UNIQUE,
  target_key TEXT NOT NULL,
  expression JSONB NOT NULL,
  payload JSONB NOT NULL,
  state TEXT NOT NULL,
  next_at TIMESTAMPTZ,
  due_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (collection, namespace, name)
)`,
      `CREATE INDEX eve_schedules_due ON public.eve_schedules (due_at) WHERE state = 'active'`,
      `CREATE TABLE public.eve_schedule_occurrences (
  execution_id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES public.eve_schedules (schedule_id) ON DELETE CASCADE,
  scheduled_at TIMESTAMPTZ NOT NULL,
  payload JSONB NOT NULL,
  attempts INTEGER NOT NULL,
  run_after TIMESTAMPTZ NOT NULL,
  holder TEXT,
  lease_until TIMESTAMPTZ
)`,
      `CREATE INDEX eve_schedule_occurrences_schedule ON public.eve_schedule_occurrences (schedule_id)`,
      `CREATE TABLE public.eve_schedule_operations (
  operation_id TEXT PRIMARY KEY,
  result JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
)`,
      `CREATE INDEX eve_schedule_operations_created ON public.eve_schedule_operations (created_at)`,
    ],
    { name: '@deepagents/eve/schedules' },
  );
}
