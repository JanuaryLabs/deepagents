import { errors } from '../error-scope.ts';

/** eve settled a delivery the channel sent without starting or joining a turn, so the 202 has no turn to name. */
export class DeliveryStartedNoTurnError extends Error {
  override readonly name = 'DeliveryStartedNoTurnError';
  static {
    errors.brand(this, 'DeliveryStartedNoTurnError');
  }
  readonly sessionId: string;
  readonly deliveryId: string;
  readonly outcome: string;

  constructor(sessionId: string, deliveryId: string, outcome: string) {
    super(
      `Delivery ${deliveryId} of eve session ${sessionId} settled ${outcome} without a turn.`,
    );
    this.sessionId = sessionId;
    this.deliveryId = deliveryId;
    this.outcome = outcome;
  }
}
