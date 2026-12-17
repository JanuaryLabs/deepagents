import { CronDate, CronExpressionParser } from 'cron-parser';
import type { ScheduleExpression } from 'eve/schedules';
import { hash } from 'node:crypto';

/** eve omits the timezone for UTC (`dynamic-schedules.mdx`, Set timing). */
const UTC = 'UTC';

/** Throws when cron-parser cannot run `expression`: a bad cron field, local datetime or timezone. */
export function validateExpression(expression: ScheduleExpression): void {
  if (expression.type === 'cron') {
    CronExpressionParser.parse(expression.cron, {
      tz: expression.timezone ?? UTC,
    });
    return;
  }
  new CronDate(expression.at, expression.timezone ?? UTC);
}

/** The cron firing after `now`: the missed ones of a late clock collapse into the one it fires. */
export function nextCronFiring(
  expression: Extract<ScheduleExpression, { type: 'cron' }>,
  now: Date,
): Date {
  return CronExpressionParser.parse(expression.cron, {
    tz: expression.timezone ?? UTC,
    currentDate: now,
  })
    .next()
    .toDate();
}

/** The instant of a one-time schedule's local datetime in its timezone. */
export function singleFiring(
  expression: Extract<ScheduleExpression, { type: 'single' }>,
): Date {
  return new CronDate(expression.at, expression.timezone ?? UTC).toDate();
}

/**
 * When the clock fires the occurrence nominally at `at`: a cron `jitter` of
 * n minutes delays it by a fixed share of them, from the schedule and the
 * occurrence, so every replica computes the same instant.
 */
export function dueAt(
  expression: ScheduleExpression,
  scheduleId: string,
  at: Date,
): Date {
  if (expression.type !== 'cron' || expression.jitter === undefined) return at;
  const share = hash(
    'sha256',
    `${scheduleId}@${at.toISOString()}`,
    'buffer',
  ).readUInt32BE(0);
  return new Date(at.getTime() + (share % (expression.jitter * 60_000)));
}
