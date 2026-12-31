import { errors } from '../error-scope.ts';

/** An occurrence's delivery failed; the clock retries it, or gives it up after its last attempt or once the channel refused its chat. */
export class ScheduleDeliveryWarning extends Error {
  override readonly name = 'ScheduleDeliveryWarning';
  static {
    errors.brand(this, 'ScheduleDeliveryWarning');
  }
  readonly code = 'DEEPAGENTS_EVE_SCHEDULE_DELIVERY_FAILED';

  constructor(executionId: string, attempt: number, failure: unknown) {
    super(
      `Delivering schedule occurrence ${executionId} failed on attempt ${attempt}: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
  }
}
