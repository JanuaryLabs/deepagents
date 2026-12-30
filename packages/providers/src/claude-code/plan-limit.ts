import { Backoff, type WallClock, delay } from '@zukhruf/async';

import { ClaudeCodeError } from './errors.ts';

/**
 * Whether requests wait for the limit of the plan: `waiting`, with the time at
 * which the wait ends in a `ClaudeCodeError`, or `over`, when no request has
 * waited two minutes any longer. Others can still wait for less than that.
 */
export type ClaudeCodeLimitState =
  { status: 'waiting'; until: string } | { status: 'over' };

const limitWaits = new Backoff({
  initial: 1000,
  multiplier: 2,
  max: 300_000,
  jitter: { kind: 'none' },
});

// The session window of a plan is 5 hours, so a longer limit is no session limit.
const LIMIT_BOUND = 5.25 * 60 * 60 * 1000;

// A limit on the requests of one minute clears before this, and is not worth
// telling.
const LONG_WAIT = 120_000;

type Wait = { readonly since: number };

/**
 * Waits out the refusals of the plan, each request for itself. The requests
 * that wait long are told as one wait.
 */
export class PlanLimit {
  readonly #clock: WallClock;
  readonly #onLimit: ((state: ClaudeCodeLimitState) => void) | undefined;
  readonly #longWaits = new Set<Wait>();

  constructor(
    clock: WallClock,
    onLimit: ((state: ClaudeCodeLimitState) => void) | undefined,
  ) {
    this.#clock = clock;
    this.#onLimit = onLimit;
  }

  /**
   * Asks a refused request again until the plan takes it. Throws when the limit
   * is no limit of the session window.
   */
  async waitOut<T>(
    ask: () => Promise<T>,
    {
      isLimited,
      signal,
    }: {
      readonly isLimited: (reply: T) => boolean;
      readonly signal: AbortSignal | undefined;
    },
  ): Promise<T> {
    const clock = this.#clock;
    const wait = { since: clock.performance.now() };
    try {
      for (let refusals = 0; ; refusals += 1) {
        const waited = clock.performance.now() - wait.since;
        const left = LIMIT_BOUND - waited;
        if (left <= 0)
          throw new ClaudeCodeError(
            'plan-limit',
            'The Claude plan refused a request for 5 hours and 15 minutes. A limit longer than its 5-hour window is a weekly limit, or a refusal of this route.',
          );
        if (waited >= LONG_WAIT) this.#tellLongWait(wait, left);
        await delay(Math.min(limitWaits.duration(refusals), left), {
          clock,
          signal,
        });
        const reply = await ask();
        if (!isLimited(reply)) return reply;
      }
    } finally {
      if (this.#longWaits.delete(wait) && this.#longWaits.size === 0)
        this.#tell({ status: 'over' });
    }
  }

  #tellLongWait(wait: Wait, left: number) {
    if (this.#longWaits.size === 0)
      this.#tell({
        status: 'waiting',
        until: new Date(this.#clock.Date.now() + left).toISOString(),
      });
    this.#longWaits.add(wait);
  }

  /** The outcome of a request does not depend on the host that is told. */
  #tell(state: ClaudeCodeLimitState) {
    try {
      this.#onLimit?.(state);
    } catch (error) {
      process.emitWarning(new OnLimitWarning(error, state));
    }
  }
}

/** `onLimit` threw, and the request goes on. */
class OnLimitWarning extends Error {
  override readonly name = 'OnLimitWarning';
  readonly code = 'DEEPAGENTS_PROVIDERS_ON_LIMIT_FAILED';
  readonly detail: string;

  constructor(failure: unknown, { status }: ClaudeCodeLimitState) {
    super(
      `The onLimit callback failed, and the request goes on: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.detail = status;
  }
}
