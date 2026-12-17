/** One tick of the schedule clock failed; the next tick runs as usual. */
export class ScheduleClockWarning extends Error {
  readonly code = 'DEEPAGENTS_EVE_SCHEDULE_CLOCK_FAILED';

  constructor(failure: unknown) {
    super(
      `The schedule clock failed a tick: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.name = 'ScheduleClockWarning';
  }
}
