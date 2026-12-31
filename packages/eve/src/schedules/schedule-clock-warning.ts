import { errors } from '../error-scope.ts';

/** One tick of the schedule clock failed; the next tick runs as usual. */
export class ScheduleClockWarning extends Error {
  override readonly name = 'ScheduleClockWarning';
  static {
    errors.brand(this, 'ScheduleClockWarning');
  }
  readonly code = 'DEEPAGENTS_EVE_SCHEDULE_CLOCK_FAILED';

  constructor(failure: unknown) {
    super(
      `The schedule clock failed a tick: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
  }
}
