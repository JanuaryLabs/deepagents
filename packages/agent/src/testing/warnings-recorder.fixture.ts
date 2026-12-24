import { Latch, untilAborted } from '@zukhruf/async';
import type { TestContext, getTestContext } from 'node:test';

/**
 * Records the process warnings that the test `t` emits from its construction
 * until it is disposed, as pytest's WarningsRecorder records a test's
 * warnings.
 *
 * The tests of a file run at the same time (ADR 0026 of @zukhruf/nx), and
 * every test's warnings reach process.on('warning'): a listener without a
 * check recorded the warnings of every test beside it, and
 * `once(process, 'warning')` took the warning of whichever test emitted first
 * (#6864). Node emits a warning on a process.nextTick in the async context of
 * its emitter, so getTestContext() names the test that emitted it; the test
 * file passes it in, since a file that imports it is a test file to the runner.
 */
export class WarningsRecorder implements Disposable {
  /** The test's warnings, in the order they were emitted. */
  readonly list: Error[] = [];
  readonly #t: TestContext;
  readonly #getTestContext: typeof getTestContext;
  readonly #first = new Latch<Error>();
  readonly #listener = (warning: Error) => {
    if (this.#getTestContext() !== this.#t) return;
    this.list.push(warning);
    this.#first.open(warning);
  };

  constructor(t: TestContext, testContext: typeof getTestContext) {
    this.#t = t;
    this.#getTestContext = testContext;
    process.on('warning', this.#listener);
  }

  /** The first warning recorded, once the test emits it; rejects when the test ends first. */
  first(): Promise<Error> {
    return untilAborted(this.#first.wait(), this.#t.signal);
  }

  [Symbol.dispose](): void {
    process.off('warning', this.#listener);
  }
}
